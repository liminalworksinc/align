// Zero-token watches: the rows align-d's watchdog checks without spending model tokens (a process exiting, a file
// changing or gaining a line, a pull request or CI run finishing, a session going idle, a cloud VM left running).
// This module is the only writer of the `watches` table (D13). It validates every new watch, enforces the limits, and
// moves rows through their states; it never runs a check itself (workers/watchdog.ts does).
//
// Who may create what:
// - Agents (agent_mcp, agent_cli) may add pid, file_mtime, file_regex, github_pr, github_ci, session_done and
//   session_idle watches. A file watch must point inside the session's repository or working folder and never under
//   Align's own folders or the credential and agent-configuration folders (agentDenyDirs: ~/.ssh, ~/.aws,
//   ~/.config/gcloud, ~/.claude, ~/.codex and others), checked when the watch is added and again before every read
//   (openWatchedFile); a file with more than one hard link is refused, because it can be a file outside the repository
//   under a second name; agents match literal text (`contains`) only, never a regular expression. A pull request or CI
//   watch must name a repository that a github.com git remote of the agent's repository or working folder names, so
//   align-d's `gh` login is not pointed at a repository the agent's work is not in. An agent's watch wakes only its own
//   session or another session of its own mission, and automatic CI fixes an agent asks for go to its own session only
//   (stored as the wake target).
// - People (human_cli, human_ui, human_remote) may add the same kinds anywhere, and may use a regular expression that
//   passes safeRegex.
// - cloud_vm_lease and colab_lease rows are registered by Align itself (auto_watcher) from commands it saw.
// - cmd_exit is refused for everyone for now: a command watch would run a shell command from align-d, outside the
//   agent's sandbox, and needs its own review (PLAN Deferred 4).
// created_by, status and the heal_* counters never come from a caller's request: the surface (CLI, MCP, worker) names
// the creator, and the counters start at zero.
//
// wake_target_mission_id is always NULL: no code reads it, a watch names the session it wakes (wake_target_session_id),
// and the watchdog falls back to the newest live session of the row's own mission_id. The column stays for a later
// build that wakes a whole mission.
//
// How the watchdog (workers/watchdog.ts) and the surfaces use this module:
// - workers/watchdog.ts reads a watched file only through openWatchedFile (file_regex: read the tail from its fd) or
//   fileWatchState (file_mtime), never by path with fs.statSync or fs.readFileSync, so an agent's row is checked against
//   the path actually opened. It matches a person's regular expression one line per slice (see safeRegex for the cost).
// - The align_watch MCP tool's schema carries wake_session_id, ttl_hours and label inside target; its handler lifts
//   them to the top level of AddWatchInput (wake_session_id, ttl_ms = ttl_hours * HOUR, label) before addWatch, which
//   refuses target fields that do not belong to the kind (KIND_FIELDS).
// - The watchdog changes rows only through this module: a row it cannot check (a cmd_exit row written straight into the
//   table) goes through failWatch(db, id, CMD_EXIT_UNSUPPORTED, now); an automatic CI fix is counted with
//   recordHeal(db, id, head_sha, now) inside the same tx() as its steer, and is sent only when recordHeal says allowed
//   (one atomic UPDATE enforces AUTO_HEAL_MAX_PER_SHA and AUTO_HEAL_MAX_TOTAL and resets the per-commit count on a new
//   head commit). For an agent's row the heal goes to wake_target_session_id, which addWatch set to the creating session.
// - A message a watch an agent added delivers to a session other than its creator (created_session_id) is text one
//   agent session sends another (D36): it goes through PR 2's peerMessage (origin agent_peer, scrubbed, wrapped by
//   untrusted(), counted in the sender's rate limit), never as Align's own supervisor message.
//
// Import-light on purpose: leases.ts imports this module and is reached from ingest, so nothing here pulls in wake,
// brief, notify or MCP code.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { scrubText } from "../scrub.ts";
import { DAY, HOUR, MIN } from "../time.ts";
import { platformAdapter, type PlatformAdapter } from "../platform/os.ts";
import { canonicalJson } from "../v3/canonical.ts";
import { confirmationCovers, newestBoundConfirmation, relaxWhat, type ProofVerifier, type RelaxRequest } from "./confirm.ts";
import { AUTO_HEAL_MAX_PER_SHA, AUTO_HEAL_MAX_TOTAL } from "./mc-thresholds.ts";

export type WatchKind = "pid" | "file_mtime" | "file_regex" | "cmd_exit" | "github_pr" | "github_ci" | "session_done" | "session_idle" | "cloud_vm_lease" | "colab_lease";
export type WatchCreator = "human_cli" | "human_ui" | "human_remote" | "agent_mcp" | "agent_cli" | "auto_watcher";

/** The kinds an agent may add. */
export const AGENT_KINDS: readonly WatchKind[] = Object.freeze(["pid", "file_mtime", "file_regex", "github_pr", "github_ci", "session_done", "session_idle"] as WatchKind[]);
/** Active watches at once, for everyone together. */
export const MAX_ACTIVE_WATCHES = 100;
/** Active watches added by agents (agent_mcp and agent_cli together). */
export const MAX_AGENT_WATCHES = 20;
/** Active github_pr and github_ci watches together. */
export const MAX_GITHUB_WATCHES = 20;
/**
 * Active watches Align registers itself (auto_watcher: cloud VM and Colab leases). Lower than MAX_ACTIVE_WATCHES so
 * commands an agent runs can never fill every slot and lock people out of adding their own watches.
 */
export const MAX_AUTO_WATCHES = 30;
/** Lifetime of a watch when the caller gives none. Agents through MCP may ask for at most 72 hours, everyone else 7 days. */
export const DEFAULT_TTL_MS = 24 * HOUR;
/** How often local watches (process, file, session) are checked. */
export const LOCAL_POLL_MS = 15_000;
/** How often a GitHub watch may call GitHub. */
export const GITHUB_POLL_MS = 60_000;
/** How often a cloud VM or Colab lease is looked at. */
export const LEASE_POLL_MS = 10 * MIN;

export interface WatchTarget {
  pid?: number; path?: string; contains?: string; regex?: string;
  repo?: string; pr?: number; run_id?: number;
  session_id?: string; idle_minutes?: number;
  provider?: "gcp"; resource?: "instance" | "tpu"; names?: string[]; zone?: string; project?: string | null;
  /** cloud_vm_lease: when the command that created the machines started, in epoch milliseconds (engine/leases.ts). */
  since_ms?: number;
  colab_url_sha?: string;
}

export interface AddWatchInput {
  kind: WatchKind; target: WatchTarget; label?: string;
  auto_heal?: boolean; notify?: ("desktop" | "terminal" | "slack")[];
  wake_session_id?: string | null; mission_id?: string | null;
  ttl_ms?: number; created_by: WatchCreator; created_session_id?: string | null;
  repo_root?: string | null; workstream_id?: string | null; cwd?: string | null;
}

export type WatchErrorCode = "invalid" | "limit" | "unknown_session" | "forbidden_path" | "unsafe_regex" | "not_found" | "not_allowed";

export class WatchError extends Error {
  readonly code: WatchErrorCode;
  constructor(code: WatchErrorCode, message: string) {
    super(message);
    this.name = "WatchError";
    this.code = code;
  }
}

export interface WatchRow {
  watch_id: string; mission_id: string | null; kind: WatchKind; label: string; target_json: string; repo_root: string | null;
  workstream_id: string | null; created_by: WatchCreator; poll_interval_ms: number; status: string; last_state_hash: string | null;
  last_state_summary: string | null; last_checked_at: number | null; trigger_reason: string | null; auto_heal: number;
  heal_attempts: number; heal_sha: string | null; heal_sha_attempts: number; notify_channels_json: string;
  wake_target_mission_id: string | null; wake_target_session_id: string | null; created_session_id: string | null;
  created_at: number; triggered_at: number | null; expires_at: number;
}

const KINDS: readonly WatchKind[] = ["pid", "file_mtime", "file_regex", "cmd_exit", "github_pr", "github_ci", "session_done", "session_idle", "cloud_vm_lease", "colab_lease"];
const CREATORS: readonly WatchCreator[] = ["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_watcher"];
const STATUSES = ["active", "triggered", "failed", "cancelled", "expired"] as const;
const CHANNELS = ["desktop", "terminal", "slack"] as const;
const LEASE_KINDS: readonly WatchKind[] = ["cloud_vm_lease", "colab_lease"];
const GITHUB_KINDS: readonly WatchKind[] = ["github_pr", "github_ci"];

const isHuman = (c: WatchCreator): boolean => c === "human_cli" || c === "human_ui" || c === "human_remote";
const isAgent = (c: WatchCreator): boolean => c === "agent_mcp" || c === "agent_cli";

/** Longest lifetimes: agents through MCP, and everyone. Shortest lifetime: one minute. */
const MCP_TTL_MAX_MS = 72 * HOUR;
const TTL_MAX_MS = 7 * DAY;
const TTL_MIN_MS = MIN;

const PID_MAX = 4_194_304;
const PATH_MAX_CHARS = 1_024;
const CONTAINS_MAX_CHARS = 200;
const REGEX_MAX_CHARS = 200;
const PR_MAX = 10_000_000;
const SESSION_ID_MAX_CHARS = 512;
const IDLE_MINUTES_DEFAULT = 10, IDLE_MINUTES_MIN = 5, IDLE_MINUTES_MAX = 1_440;
const LABEL_MAX = 120;
const SUMMARY_MAX = 200;
const REASON_MAX = 300;
const STATE_HASH_MAX = 200;
const ROOT_MAX_CHARS = 4_096;
const LIST_MAX = 1_000;
const LEASE_NAMES_MAX = 20;

// GitHub account names: letters, digits and single hyphens, no dots, at most 39 characters. Repository names: letters,
// digits, ".", "-" and "_", but not "." or ".." (a leading dot stays allowed: "<owner>/.github" is a real repository).
const GH_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GH_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const MISSION_ID = /^ms_[a-f0-9]{16}$/;
const WATCH_ID = /^wt_[a-f0-9]{16}$/;
// Google Cloud instance and TPU names, zones and project ids (the same forms leases.ts accepts from commands).
/** A Compute Engine or TPU resource name. leases.ts uses the same patterns, so a parsed lease always validates here. */
export const GCE_NAME = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** A Google Cloud zone, for example us-central1-a. */
export const GCE_ZONE = /^[a-z]+-[a-z]+[0-9]+-[a-z]$/;
/** A Google Cloud project id. */
export const GCP_PROJECT = /^[a-z][-a-z0-9]{4,28}[a-z0-9]$/;
const COLAB_SHA = /^[a-f0-9]{16,64}$/;

/** Which target fields each kind takes. Any other field is refused, so nothing unexpected is stored. */
const KIND_FIELDS: Record<WatchKind, readonly string[]> = {
  pid: ["pid"],
  file_mtime: ["path"],
  file_regex: ["path", "contains", "regex"],
  cmd_exit: [],
  github_pr: ["repo", "pr"],
  github_ci: ["repo", "run_id"],
  session_done: ["session_id"],
  session_idle: ["session_id", "idle_minutes"],
  cloud_vm_lease: ["provider", "resource", "names", "zone", "project", "since_ms"],
  colab_lease: ["colab_url_sha"],
};

// ---------------------------------------------------------------------------------------------------------------
// Text

const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Invisible format characters (Unicode Cf): bidi marks, overrides and isolates, zero-width characters, the soft hyphen,
// the byte order mark, and the tag characters U+E0000 to U+E007F that can spell hidden text.
const FORMAT = /\p{Cf}/gu;
// Invisible characters outside Cf: the variation selectors (U+FE00 to U+FE0E here, and U+E0100 to U+E01EF), which can
// carry hidden bytes one character per byte, the combining grapheme joiner, the Hangul fillers, the Khmer inherent
// vowels and the braille blank. U+FE0F is handled by EMOJI_VS below.
const INVISIBLE = /[\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufe00-\ufe0e\u{E0100}-\u{E01EF}]/gu;
// U+FE0F (emoji presentation) stays only once, right after an emoji; anywhere else, and any repeat, is removed.
const EMOJI_VS_REPEAT = /(\p{Extended_Pictographic}\ufe0f)\ufe0f+/gu;
const EMOJI_VS_STRAY = /(?<!\p{Extended_Pictographic})\ufe0f/gu;

/** Text without invisible characters that are not format characters (see INVISIBLE), keeping one U+FE0F after an emoji. */
function dropInvisible(s: string): string {
  return s.replace(INVISIBLE, "").replace(EMOJI_VS_REPEAT, "$1").replace(EMOJI_VS_STRAY, "");
}

let graphemes: Intl.Segmenter | undefined;

/**
 * s cut to at most `max` code points, ending in "..." when cut. The cut falls between grapheme clusters, so a flag,
 * a skin-tone emoji or a letter with combining marks is kept whole or dropped whole, never split.
 */
export function clipText(s: string, max: number): string {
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
 * One line of at most `max` code points: line breaks folded to spaces, control, format and other invisible characters
 * removed (dropInvisible), and only then secrets scrubbed, so a secret split by a hidden character is joined before the
 * scrub sees it.
 */
function cleanText(raw: string, max: number): string {
  const visible = dropInvisible(String(raw).toWellFormed().replace(LINE_BREAKS, " ").replace(CONTROL, "").replace(FORMAT, ""));
  return clipText(scrubText(visible).replace(/ {2,}/g, " ").trim(), max);
}

// ---------------------------------------------------------------------------------------------------------------
// Regular expressions

/** A quantifier at src[i] ("*", "+", "?", "{n}", "{n,}", "{n,m}"): its length and whether it repeats (can match twice or more). */
function quantifierAt(src: string, i: number): { len: number; repeats: boolean } | null {
  const c = src[i];
  if (c === "*" || c === "+") return { len: 1, repeats: true };
  if (c === "?") return { len: 1, repeats: false };
  if (c === "{") {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i));
    if (!m) return null;
    const low = Number(m[1]);
    const high = m[2] === undefined ? low : m[3] === "" ? Infinity : Number(m[3]);
    return { len: m[0].length, repeats: high >= 2 };
  }
  return null;
}

/** Length of the escape sequence starting with the backslash at src[i]. */
function escapeLength(src: string, i: number): number {
  const c = src[i + 1];
  if (c === undefined) return 1;
  if ((c === "u" || c === "p" || c === "P") && src[i + 2] === "{") {
    const close = src.indexOf("}", i + 3);
    return close === -1 ? 2 : close - i + 1;
  }
  if (c === "k" && src[i + 2] === "<") {
    const close = src.indexOf(">", i + 3);
    return close === -1 ? 2 : close - i + 1;
  }
  return 2;
}

/**
 * Why a pattern is refused, or null. Refused: a backreference (\1 to \9, \k<name>), a lookbehind, or a group repeated
 * by a quantifier whose content holds another quantifier or an alternation ("(a+)+", "(\w*)*", "(a|aa)+"), the forms
 * that make a backtracking matcher take exponential time.
 */
function unsafeReason(src: string): string | null {
  // One frame per open group: whether its content (at any depth) has a quantifier or an alternation.
  const frames: { quant: boolean; alt: boolean }[] = [{ quant: false, alt: false }];
  let i = 0;
  let afterAtom = false;
  while (i < src.length) {
    const c = src[i];
    const top = frames[frames.length - 1];
    if (c === "\\") {
      const next = src[i + 1];
      if (next !== undefined && /[1-9]/.test(next)) return "a backreference";
      if (next === "k" && src[i + 2] === "<") return "a backreference";
      i += escapeLength(src, i);
      afterAtom = true;
      continue;
    }
    if (c === "[") {
      // A character class is one atom; skip to its closing bracket.
      let j = i + 1;
      if (src[j] === "^") j++;
      while (j < src.length && src[j] !== "]") j += src[j] === "\\" ? escapeLength(src, j) : 1;
      i = j + 1;
      afterAtom = true;
      continue;
    }
    if (c === "(") {
      if (src.startsWith("(?<=", i) || src.startsWith("(?<!", i)) return "a lookbehind";
      frames.push({ quant: false, alt: false });
      if (src[i + 1] === "?") {
        if (src[i + 2] === "<") {
          const close = src.indexOf(">", i + 3);
          i = close === -1 ? i + 3 : close + 1;
        } else i += 3;
      } else i += 1;
      afterAtom = false;
      continue;
    }
    if (c === ")") {
      const inner = frames.length > 1 ? frames.pop()! : { quant: false, alt: false };
      const parent = frames[frames.length - 1];
      i += 1;
      const q = quantifierAt(src, i);
      if (q) {
        if (q.repeats && (inner.quant || inner.alt)) return "a repeated group that itself repeats or has alternatives";
        i += q.len;
        if (src[i] === "?") i += 1;
        parent.quant = true;
      }
      parent.quant ||= inner.quant;
      parent.alt ||= inner.alt;
      afterAtom = false;
      continue;
    }
    if (c === "|") {
      top.alt = true;
      i += 1;
      afterAtom = false;
      continue;
    }
    const q = afterAtom ? quantifierAt(src, i) : null;
    if (q) {
      top.quant = true;
      i += q.len;
      if (src[i] === "?") i += 1;
      afterAtom = false;
      continue;
    }
    i += 1;
    afterAtom = c !== "^" && c !== "$";
  }
  return null;
}

// The cost check. A backtracking matcher that finds no match tries every start position in the line, and at each one
// every way of splitting the text among the pattern's variable parts. A part that repeats without a limit ("*", "+",
// "{n,}") can stop at about n places in a line of n characters; two such parts in a row that can match the same text
// give n * n splits per start, and so on. A repeating part is harmless when every character that can come right after
// it is one it cannot match (`\d+ passed`, `[^"]+"`, `\w+$`, `\d+(\.\d+)?s`): then only the longest run can lead on,
// so it adds a scan of the run but no extra splits. A part at the very end of the pattern is harmless too: reaching it
// means the match has already succeeded. A bounded part ("?", "{0,5}", "{1,200}") tries each of its lengths: when the
// next character cannot continue it, each length costs one step; otherwise each length runs the rest of the pattern
// again. Alternatives that can start with the same character add up the same way, and a repeated group of such
// alternatives multiplies them once per pass.
//
// Zero-width parts take no character but can still fail. A \b or \B at the end does not complete the match, so a repeat
// before it is not "at the very end". A lookahead runs its own pattern at every place it is reached, before anything
// after it is tried, so a repeat before a lookahead is never pinned by what follows the lookahead: each of its splits
// runs the lookahead again (`\d+(?=.*x)` is cubic in the line, like `\d+.*x`).

interface CharSet { src: string; points: number[]; unknown: boolean; re?: RegExp }
interface RxAtom {
  kind: "set" | "group" | "look" | "anchor";
  anchor?: "start" | "end" | "boundary";
  set?: CharSet;
  branches?: RxAtom[][];
  min: number;
  max: number;
}
/**
 * What can come right after a part: "success" (the whole match is complete), "accept" (the end of a lookahead's own
 * pattern: that lookahead is decided, but it runs again wherever it is reached, so a repeat that ends there still
 * costs a scan each time), "unknown", or the character sets that can come next (end: or the end of the line). \b and
 * \B pass the next sets through (but never "success" or "accept": they can fail); a lookahead makes what comes next
 * "unknown" (it runs at every split of the part before it).
 */
type RxNext = { kind: "success" } | { kind: "accept" } | { kind: "unknown" } | { kind: "sets"; sets: CharSet[]; end: boolean };
/** deg: how many unpinned unbounded repeats chain together (each multiplies the work by the line length). ways: the
 * number of steps per position (one plus the extra lengths and paths the bounded parts try). */
interface RxCost { deg: number; ways: number }

/** Unbounded repeats that may chain: one (deg 1) is fine, two would make matching grow with the cube of the line. */
const REGEX_MAX_DEG = 1;
/**
 * Steps allowed per position: with one unbounded repeat (each step is then a scan of the line), and with none. The
 * measured cost of what these limits allow is in the safeRegex comment.
 */
const REGEX_MAX_WAYS_LINEAR = 4, REGEX_MAX_WAYS = 256;
const WAYS_CAP = 1e12;
/** Character sets a next-set may list before it counts as unknown (keeps the check small on long alternations). */
const NEXT_SETS_MAX = 64;

/** The interval end points of the built-in classes \d, \w, \s and ".", so an overlap test can be exact (see overlaps). */
const BUILTIN_POINTS: Record<string, number[]> = {
  d: [0x30, 0x39],
  w: [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x61, 0x7a],
  s: [0x09, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff],
  ".": [0x0a, 0x0d, 0x2028, 0x2029],
};

/** A pattern the regex engine would refuse, or one written in a way this check does not read. */
class RxSyntax extends Error {}
const bad = (): never => {
  throw new RxSyntax();
};

/** The number these hex digits stand for. */
const hex = (digits: string): number => (/^[0-9a-fA-F]+$/.test(digits) ? parseInt(digits, 16) : bad());

/**
 * The code point a character escape at src[i] (a backslash) stands for, or null when it is not a single character. With
 * flag "u" only punctuation that has a meaning in a pattern can be escaped; any other escape is a mistake.
 */
function charEscape(src: string, i: number, inClass: boolean): { cp: number; next: number } | null {
  const c = src[i + 1] ?? bad();
  const simple = "tnvfr".indexOf(c);
  if (simple >= 0) return { cp: [9, 10, 11, 12, 13][simple], next: i + 2 };
  if (c === "0") return /[0-9]/.test(src[i + 2] ?? "") ? bad() : { cp: 0, next: i + 2 };
  if (inClass && c === "b") return { cp: 8, next: i + 2 };
  if (c === "c") return /[a-zA-Z]/.test(src[i + 2] ?? "") ? { cp: src.charCodeAt(i + 2) % 32, next: i + 3 } : bad();
  if (c === "x") return /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4)) ? { cp: hex(src.slice(i + 2, i + 4)), next: i + 4 } : bad();
  if (c === "u") {
    if (src[i + 2] === "{") {
      const close = src.indexOf("}", i + 3);
      const cp = close === -1 ? bad() : hex(src.slice(i + 3, close));
      return cp > 0x10ffff ? bad() : { cp, next: close + 1 };
    }
    if (!/^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) return bad();
    let cp = hex(src.slice(i + 2, i + 6));
    let next = i + 6;
    if (cp >= 0xd800 && cp <= 0xdbff && src.startsWith("\\u", next) && /^[0-9a-fA-F]{4}$/.test(src.slice(next + 2, next + 6))) {
      const low = hex(src.slice(next + 2, next + 6));
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        next += 6;
      }
    }
    return { cp, next };
  }
  if ("dDwWsSpP".includes(c) || (!inClass && "bB".includes(c))) return null;
  if ("^$\\.*+?()[]{}|/".includes(c) || (inClass && c === "-")) return { cp: c.charCodeAt(0), next: i + 2 };
  return bad();
}

const charSource = (cp: number): string => `\\u{${cp.toString(16)}}`;

/** Every character a \p{...} name or a group's flags can have. */
const NAME_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_=";
/** `text`, put together from NAME_CHARS; any other character is refused. */
const nameSource = (text: string): string => Array.from(text, (c) => NAME_CHARS[NAME_CHARS.indexOf(c)] ?? bad()).join("");
/** The largest count the engine tells apart; it reads every larger one as this one. */
const COUNT_MAX = 2 ** 31 - 1;

/**
 * Reads a pattern (the syntax of flag "u") and writes it again in `out`, part by part as it understood each: every
 * character as its number, everything else from the fixed pieces in this class. Only `out` is ever compiled, so the
 * engine runs exactly the pattern whose cost was worked out, also where the two would read the person's text
 * differently. A part this class does not know is refused. Groups capture nothing in `out`: a watch only asks whether
 * a line matches.
 */
class RxParser {
  out = "";
  private i = 0;
  private readonly src: string;
  private readonly caseFolds: boolean;
  constructor(src: string) {
    this.src = src;
    this.caseFolds = /\(\?[a-zA-Z-]+:/.test(src);
  }

  /** The whole pattern. */
  parse(): RxAtom[][] {
    const branches = this.alternatives();
    return this.i === this.src.length ? branches : bad();
  }

  private alternatives(): RxAtom[][] {
    const out = [this.sequence()];
    while (this.src[this.i] === "|") {
      this.i++;
      this.out += "|";
      out.push(this.sequence());
    }
    return out;
  }

  private sequence(): RxAtom[] {
    const out: RxAtom[] = [];
    while (this.i < this.src.length && this.src[this.i] !== "|" && this.src[this.i] !== ")") {
      const a = this.atom();
      const m = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})(\??)/.exec(this.src.slice(this.i));
      if (m) {
        if (a.kind === "anchor" || a.kind === "look") return bad();
        if (m[1]) [a.min, a.max] = m[1] === "*" ? [0, Infinity] : m[1] === "+" ? [1, Infinity] : [0, 1];
        else {
          a.min = Math.min(COUNT_MAX, Number(m[2]));
          a.max = m[3] === undefined ? a.min : m[4] === "" ? Infinity : Math.min(COUNT_MAX, Number(m[4]));
          if (a.max < a.min) return bad();
        }
        this.out += `{${a.min},${a.max === Infinity ? "" : a.max}}${m[5] ? "?" : ""}`;
        this.i += m[0].length;
      }
      out.push(a);
    }
    return out;
  }

  private set(src: string, points: number[], unknown = false): RxAtom {
    this.out += src;
    return { kind: "set", set: { src, points, unknown: unknown || this.caseFolds }, min: 1, max: 1 };
  }

  private group(kind: "group" | "look", open: string, skip: number): RxAtom {
    this.i += skip;
    this.out += open;
    const branches = this.alternatives();
    if (this.src[this.i] !== ")") return bad();
    this.i += 1;
    this.out += ")";
    return { kind, branches, min: 1, max: 1 };
  }

  private anchor(anchor: RxAtom["anchor"], src: string): RxAtom {
    this.i += src.length;
    this.out += src;
    return { kind: "anchor", anchor, min: 1, max: 1 };
  }

  /** \d, \D, \w, \W, \s or \S at src[i], or null. */
  private builtin(i: number): { src: string; points: number[] } | null {
    const at = this.src[i] === "\\" ? "dDwWsS".indexOf(this.src[i + 1] || " ") : -1;
    return at < 0 ? null : { src: ["\\d", "\\D", "\\w", "\\W", "\\s", "\\S"][at], points: BUILTIN_POINTS["ddwwss"[at]] };
  }

  /** \p{...} or \P{...} at src[i], or null. The engine knows the names, and refuses one that does not exist. */
  private property(i: number): { src: string; next: number } | null {
    const m = /^\\(?:(p)|P)\{([^}]*)\}/.exec(this.src.slice(i));
    return m && { src: `${m[1] ? "\\p" : "\\P"}{${nameSource(m[2])}}`, next: i + m[0].length };
  }

  private atom(): RxAtom {
    const s = this.src;
    const c = s[this.i];
    if (c === "^") return this.anchor("start", "^");
    if (c === "$") return this.anchor("end", "$");
    if (c === ".") {
      this.i++;
      return this.set(".", BUILTIN_POINTS["."]);
    }
    if (c === "(") {
      if (s[this.i + 1] !== "?") return this.group("group", "(?:", 1);
      if (s.startsWith("(?=", this.i)) return this.group("look", "(?=", 3);
      if (s.startsWith("(?!", this.i)) return this.group("look", "(?!", 3);
      const named = /^\(\?<[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*>/u.exec(s.slice(this.i));
      if (named) return this.group("group", "(?:", named[0].length);
      const flags = /^\(\?([ims]*)(?:(-)([ims]*))?:/.exec(s.slice(this.i)) ?? bad();
      return this.group("group", `(?${nameSource(flags[1])}${flags[2] ? "-" : ""}${nameSource(flags[3] ?? "")}:`, flags[0].length);
    }
    if (c === "[") return this.charClass();
    if (c === "\\") {
      if (s[this.i + 1] === "b") return this.anchor("boundary", "\\b");
      if (s[this.i + 1] === "B") return this.anchor("boundary", "\\B");
      const known = this.builtin(this.i);
      if (known) {
        this.i += 2;
        return this.set(known.src, known.points);
      }
      const ch = charEscape(s, this.i, false);
      if (ch) {
        this.i = ch.next;
        return this.set(charSource(ch.cp), [ch.cp]);
      }
      // A set this check cannot reason about.
      const prop = this.property(this.i) ?? bad();
      this.i = prop.next;
      return this.set(prop.src, [], true);
    }
    if ("*+?{}]".includes(c)) return bad();
    const cp = s.codePointAt(this.i) as number;
    this.i += cp > 0xffff ? 2 : 1;
    return this.set(charSource(cp), [cp]);
  }

  private charClass(): RxAtom {
    const s = this.src;
    let j = this.i + 1;
    let src = "[";
    if (s[j] === "^") {
      j++;
      src += "^";
    }
    const points: number[] = [];
    let unknown = false;
    /** One character's code point, or null for a class such as \d, which is written to `src` here. */
    const classAtom = (): number | null => {
      if (s[j] !== "\\") {
        const cp = s.codePointAt(j) as number;
        j += cp > 0xffff ? 2 : 1;
        return cp;
      }
      const known = this.builtin(j);
      if (known) {
        points.push(...known.points);
        src += known.src;
        j += 2;
        return null;
      }
      const ch = charEscape(s, j, true);
      if (ch) {
        j = ch.next;
        return ch.cp;
      }
      const prop = this.property(j) ?? bad();
      unknown = true;
      src += prop.src;
      j = prop.next;
      return null;
    };
    while (j < s.length && s[j] !== "]") {
      const lo = classAtom();
      const range = s[j] === "-" && j + 1 < s.length && s[j + 1] !== "]";
      if (lo === null) {
        if (range) return bad();
        continue;
      }
      points.push(lo);
      src += charSource(lo);
      if (!range) continue;
      j++;
      const hi = classAtom();
      if (hi === null || hi < lo) return bad();
      points.push(hi);
      src += `-${charSource(hi)}`;
    }
    if (s[j] !== "]") return bad();
    this.i = j + 1;
    return this.set(`${src}]`, points, unknown);
  }
}

function setMatcher(s: CharSet): RegExp {
  s.re ??= new RegExp(`^(?:${s.src})$`, "u");
  return s.re;
}

/**
 * Whether two sets share a character. Each set is a union of code point intervals whose ends are in `points` (or one
 * past them, for a negated set), and two such unions that meet always share one of those ends, so testing the ends
 * and their neighbours against both sets is exact. Sets this check cannot list (\p{...}, a case-folding modifier)
 * always count as sharing.
 */
function overlaps(a: CharSet, b: CharSet): boolean {
  if (a.unknown || b.unknown) return true;
  const candidates = new Set<number>([0, 0x10ffff]);
  for (const p of [...a.points, ...b.points]) {
    for (const q of [p - 1, p, p + 1]) if (q >= 0 && q <= 0x10ffff) candidates.add(q);
  }
  const ra = setMatcher(a), rb = setMatcher(b);
  for (const cp of candidates) {
    const ch = String.fromCodePoint(cp);
    if (ra.test(ch) && rb.test(ch)) return true;
  }
  return false;
}

const mulWays = (a: number, b: number): number => Math.min(WAYS_CAP, a * b);
const UNKNOWN: RxNext = { kind: "unknown" };
const ACCEPT: RxNext = { kind: "accept" };
const END: RxNext = { kind: "sets", sets: [], end: true };

/** What can come next when either a or b can: success wins (the match can end there), then accept, then unknown. */
function unionNext(a: RxNext, b: RxNext): RxNext {
  if (a.kind === "success" || b.kind === "success") return { kind: "success" };
  if (a.kind === "accept" || b.kind === "accept") return ACCEPT;
  if (a.kind === "unknown" || b.kind === "unknown") return UNKNOWN;
  const sets = [...a.sets, ...b.sets];
  return sets.length > NEXT_SETS_MAX ? UNKNOWN : { kind: "sets", sets, end: a.end || b.end };
}

/** What can come first in `atoms` followed by `next`. */
function firstOf(atoms: RxAtom[], next: RxNext): RxNext {
  let cur = next;
  for (let j = atoms.length - 1; j >= 0; j--) cur = firstStep(atoms[j], cur);
  return cur;
}

/** What can come first in one atom followed by `next` (the atom's own first characters, plus `next` when it can be empty). */
function firstStep(a: RxAtom, next: RxNext): RxNext {
  if (a.kind === "anchor") {
    // \b and \B take no character, so what follows them follows; but they can fail, so the match is not complete
    // before them. "$" and a later "^" hold at one place only.
    if (a.anchor === "boundary") return next.kind === "success" || next.kind === "accept" ? UNKNOWN : next;
    return END;
  }
  // A lookahead runs before anything after it is tried, at every place it is reached: nothing before it is pinned by
  // what follows it, or complete.
  if (a.kind === "look") return UNKNOWN;
  if (a.kind === "set") {
    const own: RxNext = { kind: "sets", sets: [a.set as CharSet], end: false };
    return a.min >= 1 ? own : unionNext(own, next);
  }
  let own: RxNext = { kind: "sets", sets: [], end: false };
  for (const b of a.branches as RxAtom[][]) own = unionNext(own, firstOf(b, next));
  return a.min >= 1 ? own : unionNext(own, next);
}

/** Whether every character that can come next is one `set` cannot match, so only the longest run of `set` can lead on. */
function pinnedBy(set: CharSet | null, next: RxNext): boolean {
  return set !== null && next.kind === "sets" && next.sets.every((n) => !overlaps(set, n));
}

/**
 * The cost of a variable part a (a set, or a repeated group when set is null) followed by `next` and then `rest`. At
 * the end of the whole pattern it is free (the match is complete); at the end of a lookahead's pattern it costs one
 * scan, like a pinned part (the lookahead is decided by its first way through, but runs again wherever it is reached).
 */
function partCost(a: RxAtom, set: CharSet | null, next: RxNext, rest: RxCost): RxCost {
  if (a.min === a.max || next.kind === "success") return rest;
  const pinned = next.kind === "accept" || pinnedBy(set, next);
  if (a.max === Infinity) return { deg: pinned ? Math.max(1, rest.deg) : rest.deg + 1, ways: rest.ways };
  // Each of the k lengths is tried. Pinned, all but one fail at the next character: k - 1 extra steps. Otherwise each
  // length runs the rest again.
  const k = a.max - a.min + 1;
  return { deg: rest.deg, ways: pinned ? Math.min(WAYS_CAP, rest.ways + k - 1) : mulWays(rest.ways, k) };
}

/** The first character set a branch must match, or null when it is not known (it starts optional, with a group, ...). */
function firstSet(branch: RxAtom[]): CharSet | null {
  const a = branch[0];
  return a && a.kind === "set" && a.min >= 1 ? (a.set as CharSet) : null;
}

/** The cost of alternatives, each followed by `next` then `rest`: deg is the worst; ways add up only for alternatives that can start with the same character. */
function alternativesCost(branches: RxAtom[][], next: RxNext, rest: RxCost): RxCost {
  const costs = branches.map((b) => sequenceCost(b, next, rest));
  const firsts = branches.map(firstSet);
  let ways = 0;
  for (let i = 0; i < branches.length; i++) {
    let sum = 0;
    for (let j = 0; j < branches.length; j++) {
      const fi = firsts[i], fj = firsts[j];
      if (i === j || !fi || !fj || overlaps(fi, fj)) sum = Math.min(WAYS_CAP, sum + costs[j].ways);
    }
    ways = Math.max(ways, sum);
  }
  return { deg: Math.max(...costs.map((c) => c.deg)), ways };
}

/** The cost of running one part and then another at the same place: the larger degree wins; equal degrees add their steps. */
function thenCost(a: RxCost, b: RxCost): RxCost {
  if (a.deg !== b.deg) return a.deg > b.deg ? a : b;
  return { deg: a.deg, ways: Math.min(WAYS_CAP, a.ways + b.ways) };
}

/** The cost of atoms followed by `next` and then a continuation that costs `rest`, worked out from the end. */
function sequenceCost(atoms: RxAtom[], next: RxNext, rest: RxCost): RxCost {
  let cost = rest;
  let nx = next;
  for (let j = atoms.length - 1; j >= 0; j--) {
    const a = atoms[j];
    if (a.kind === "anchor") {
      nx = firstStep(a, nx);
      continue;
    }
    if (a.kind === "look") {
      // The lookahead's own pattern runs first, then the rest: their costs add, and every split of a repeat before
      // the lookahead pays both (nx becomes unknown, so that repeat is never pinned or last).
      const inner = alternativesCost(a.branches as RxAtom[][], ACCEPT, { deg: 0, ways: 1 });
      cost = thenCost(inner, cost);
      nx = firstStep(a, nx);
      continue;
    }
    if (a.kind === "set") {
      cost = partCost(a, a.set as CharSet, nx, cost);
      nx = firstStep(a, nx);
      continue;
    }
    // A group. Repeated more than once, it is a variable part of its own, and each pass through it tries its
    // alternatives: with alternatives that can start alike (`(?:a|ab){1,9}`), the paths multiply once per pass. Its
    // content is fixed text otherwise (a quantifier inside a repeated group is refused as nested repetition). At most
    // once, its alternatives are worked out in place.
    if (a.max >= 2) {
      cost = partCost(a, null, nx, cost);
      const pass = alternativesCost(a.branches as RxAtom[][], UNKNOWN, { deg: 0, ways: 1 });
      if (pass.deg > 0) cost = { deg: cost.deg + pass.deg * Math.min(a.max, 8), ways: cost.ways };
      if (pass.ways > 1) cost = { deg: cost.deg, ways: mulWays(cost.ways, a.max === Infinity ? WAYS_CAP : Math.min(WAYS_CAP, pass.ways ** a.max)) };
    } else if (a.max === 1) {
      const inner = alternativesCost(a.branches as RxAtom[][], nx, cost);
      cost = a.min === 0 ? { deg: Math.max(inner.deg, cost.deg), ways: Math.min(WAYS_CAP, inner.ways + cost.ways) } : inner;
    }
    nx = firstStep(a, nx);
  }
  return cost;
}

/** The cost a pattern that has no exponential form is given by the check (exported for tests). */
export function regexCost(src: string): RxCost {
  return costOf(new RxParser(src).parse());
}

const costOf = (branches: RxAtom[][]): RxCost => alternativesCost(branches, { kind: "success" }, { deg: 0, ways: 1 });

/** Why a pattern that has no exponential form could still be slow (a clause, and a hint for after the sentence), or null. */
function slowReason(cost: RxCost): { clause: string; hint?: string } | null {
  if (cost.deg > REGEX_MAX_DEG) {
    return {
      clause: "two repeats without a limit (*, + or {n,}) that can match the same text, as in .*a.*b or \\w+\\s*\\w+",
      hint: "A watch already matches anywhere in a line, so a leading .* is not needed.",
    };
  }
  if (cost.ways > (cost.deg > 0 ? REGEX_MAX_WAYS_LINEAR : REGEX_MAX_WAYS)) {
    return { clause: "too many optional parts, ranges like {0,9} or {1,200}, or alternatives that can match the same text" };
  }
  return null;
}

/**
 * Compile what RxParser read of a person's watch pattern, with flag "u", or throw WatchError("unsafe_regex"). At most 200 characters; no
 * backreferences, lookbehinds, or repeated groups that repeat inside (the exponential forms); and none of the slow
 * polynomial forms: two repeats without a limit that can trade characters between them (`.*.*x`, `.*a.*b`, `\d+\w+x`,
 * `\s+\s+$`), or too many optional parts, ranges and alternatives that can match the same text (`.*a?a?a?x`,
 * `a{1,200}a{1,200}x`, `.*\d{0,10}%`), including those hidden behind a zero-width part (`\d+(?=.*x)`, `.*.*\b`,
 * `\S*?(?!.*)`). A repeat that every possible next character stops (`\d+ passed, \d+ failed`, `[^"]+"`,
 * `\d+(\.\d+)?s`), or one at the very end, is allowed.
 *
 * Cost: the watchdog matches line by line over a bounded tail of the file (last 64 KB, lines cut at 4 KB). An allowed
 * pattern is at worst quadratic in the line. On a line of 4,096 characters, `\d+ passed` takes about 5 to 10 ms; the
 * slowest allowed patterns a random search over about 60,000 accepted patterns (lookaheads, \b and \B included) found
 * took about 120 ms (`.{0,3}[^\s]{2,}\d[ab]{2,}[a-z]*?` on "7a7a..."), and none grew faster than quadratic (measured on
 * a laptop, Node 26). A 64 KB tail is 16 such lines, so one regex watch can take about two seconds per pass when the
 * file is built to be slow. The watchdog must not match a whole tail in one synchronous slice: it matches one line per
 * slice (yielding in between), and only the bytes appended since its last check.
 */
export function safeRegex(src: string): RegExp {
  if (typeof src !== "string" || src.length === 0) throw new WatchError("unsafe_regex", "The pattern is empty.");
  if (src.length > REGEX_MAX_CHARS) throw new WatchError("unsafe_regex", `The pattern is longer than ${REGEX_MAX_CHARS} characters.`);
  if (src.includes("\0")) throw new WatchError("unsafe_regex", "The pattern contains a NUL character.");
  const unsafe = unsafeReason(src);
  let why: { clause: string; hint?: string } | null = unsafe ? { clause: unsafe } : null;
  let re: RegExp | null = null;
  if (!why) {
    try {
      const parser = new RxParser(src);
      why = slowReason(costOf(parser.parse()));
      // Never the text itself: what the parser wrote is what was checked (RxParser).
      if (!why) re = new RegExp(parser.out, "u");
    } catch {
      throw new WatchError("unsafe_regex", "The pattern is not a valid regular expression.");
    }
  }
  if (why || !re) {
    throw new WatchError("unsafe_regex", `The pattern has ${why?.clause}, which can make matching very slow.${why?.hint ? ` ${why.hint}` : ""} Use a simpler pattern.`);
  }
  return re;
}

// ---------------------------------------------------------------------------------------------------------------
// Paths

/** The host facts the agent path rules read. Every field defaults to this machine; tests pass other platforms. */
export interface WatchPathHost {
  /** Default process.platform. Anything other than darwin and win32 behaves as linux. */
  platform?: NodeJS.Platform | string;
  /** Default os.homedir. */
  homedir?: () => string;
  /** Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Default fs.realpathSync.native. Throws for a path that does not exist. */
  realpath?: (p: string) => string;
}

const nativeRealpath = (q: string): string => fs.realpathSync.native(q);

const adapters = new Map<string, PlatformAdapter>();
function adapterFor(platform: NodeJS.Platform | string): PlatformAdapter {
  let a = adapters.get(platform);
  if (!a) adapters.set(platform, (a = platformAdapter({ platform })));
  return a;
}

/** Where macOS shows the data volume a second time (as a pathKey: lower case). */
const DARWIN_DATA = "/system/volumes/data";

/**
 * A path's comparison key: the platform's pathKey (separators and dots normalized, case folded on darwin and win32),
 * and on darwin without the /System/Volumes/Data prefix. macOS shows its data volume both at / and under
 * /System/Volumes/Data (firmlinks, which realpath keeps as written), so /System/Volumes/Data/Users/x/.ssh is ~/.ssh.
 */
function keyOf(a: PlatformAdapter, p: string): string {
  const k = a.pathKey(p);
  if (a.os !== "darwin") return k;
  return k === DARWIN_DATA ? "/" : k.startsWith(`${DARWIN_DATA}/`) ? k.slice(DARWIN_DATA.length) : k;
}

/** Whether key is dirKey or inside it (both from keyOf). */
function withinKey(a: PlatformAdapter, key: string, dirKey: string): boolean {
  return key === dirKey || key.startsWith(dirKey.endsWith(a.pathApi.sep) ? dirKey : dirKey + a.pathApi.sep);
}

/** p as an absolute path of the platform (forward slashes accepted on win32), or null. */
function absoluteOn(a: PlatformAdapter, p: string | null | undefined): string | null {
  if (typeof p !== "string" || !p || p.includes("\0")) return null;
  const q = a.os === "win32" ? p.replaceAll("/", "\\") : p;
  return a.pathApi.isAbsolute(q) ? q : null;
}

/** On linux (WSL), a Windows drive mounted at /mnt/<letter> (drvfs). */
const WSL_DRIVE = /^\/mnt\/[a-z]$/i;

/**
 * A usable containment root: absolute, and not a whole disk ("/", "C:\", on darwin /System/Volumes/Data, or on linux a
 * WSL drive mount such as /mnt/c), which would allow every path.
 */
function usableRoot(a: PlatformAdapter, r: string | null | undefined): r is string {
  const p = absoluteOn(a, r);
  if (!p) return false;
  const t = a.pathApi.normalize(p);
  const bare = (k: string): string => k.replace(/[\\/]+$/, "");
  const key = bare(keyOf(a, t));
  if (a.os === "linux" && WSL_DRIVE.test(key)) return false;
  return key !== bare(keyOf(a, a.pathApi.parse(t).root));
}

/** Credential and agent-configuration files and folders under the home folder, relative to it. */
const HOME_DENY: readonly string[][] = [
  [".ssh"], [".aws"], [".azure"], [".config", "gcloud"], [".config", "gh"], [".docker"], [".kube"], [".gnupg"],
  [".netrc"], [".git-credentials"], [".npmrc"], [".pypirc"], [".claude"], [".claude.json"], [".codex"], [".gemini"],
  [".cursor"], [".antigravity"], [".config", "openai"], [".config", "opencode"], [".local", "share", "opencode"],
  [".local", "state", "opencode"], [".config", "align"], [".align-local"], [".align"],
];
/**
 * Under WSL the Windows side's home folders are seen at /mnt/<drive>/Users/<name>/, and drvfs ignores case: the same
 * credential folders there (and gcloud and GitHub CLI under AppData\Roaming) are denied on linux, matched without
 * regard to case. os.homedir() under WSL is the Linux home, so agentDenyDirs alone never names them.
 */
const WSL_WINDOWS_HOME_DENY = new RegExp(
  `^/mnt/[a-z]/users/[^/]+/(?:${[...HOME_DENY.map((parts) => parts.join("/")), "appdata/roaming/gcloud", "appdata/roaming/github cli"]
    .map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:/|$)`,
  "i",
);
/** Environment variables that move one of those to another place. */
const ENV_DENY = ["CLOUDSDK_CONFIG", "GH_CONFIG_DIR", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "AZURE_CONFIG_DIR", "DOCKER_CONFIG",
  "GNUPGHOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ALIGN_SUPERVISION_HOME", "ALIGN_HOME"];
/** The folders under XDG_CONFIG_HOME, XDG_DATA_HOME and XDG_STATE_HOME that hold credentials or agent data. */
const XDG_DENY: readonly [string, string[]][] = [
  ["XDG_CONFIG_HOME", ["gcloud", "gh", "openai", "opencode", "align"]],
  ["XDG_DATA_HOME", ["opencode"]],
  ["XDG_STATE_HOME", ["opencode"]],
];

/**
 * The files and folders an agent's file watch may never point into: the person's credential and agent-configuration
 * folders (~/.ssh, ~/.aws, ~/.azure, ~/.config/gcloud, ~/.config/gh, ~/.docker, ~/.kube, ~/.gnupg, ~/.netrc,
 * ~/.git-credentials, ~/.npmrc, ~/.pypirc, ~/.claude, ~/.claude.json, ~/.codex, ~/.gemini, ~/.cursor, ~/.antigravity,
 * ~/.config/openai, and opencode's ~/.config/opencode, ~/.local/share/opencode and ~/.local/state/opencode), Align's
 * own (~/.config/align, ~/.align-local, ~/.align), the places environment variables move those to (CLOUDSDK_CONFIG,
 * GH_CONFIG_DIR, CLAUDE_CONFIG_DIR, CODEX_HOME, ALIGN_SUPERVISION_HOME and others), the same folders under
 * XDG_CONFIG_HOME, XDG_DATA_HOME and XDG_STATE_HOME, and on win32 gcloud and GitHub CLI under APPDATA. On linux the
 * path checks also deny the same folders under any WSL Windows home (/mnt/<drive>/Users/<name>/, see
 * WSL_WINDOWS_HOME_DENY), which this list cannot name because the user names there are not known.
 */
export function agentDenyDirs(host: WatchPathHost = {}): string[] {
  const a = adapterFor(host.platform ?? process.platform);
  const api = a.pathApi;
  const env = host.env ?? process.env;
  const envValue = (key: string): string | undefined => {
    if (a.os !== "win32") return env[key] || undefined;
    const hit = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
    return (hit && env[hit]) || undefined;
  };
  const home = absoluteOn(a, (host.homedir ?? os.homedir)());
  const out: string[] = home ? HOME_DENY.map((parts) => api.join(home, ...parts)) : [];
  for (const k of ENV_DENY) {
    const v = absoluteOn(a, envValue(k));
    if (v) out.push(v);
  }
  for (const [k, names] of XDG_DENY) {
    const base = absoluteOn(a, envValue(k));
    if (base) out.push(...names.map((n) => api.join(base, n)));
  }
  const appData = a.os === "win32" ? absoluteOn(a, envValue("APPDATA")) : null;
  if (appData) out.push(api.join(appData, "gcloud"), api.join(appData, "GitHub CLI"));
  return out;
}

/** Whether p (absolute) is inside one of the roots and in none of the deny keys, comparing keyOf keys. */
function lexicalAllowed(a: PlatformAdapter, p: string, rootKeys: string[], denyKeys: Iterable<string>): boolean {
  const abs = absoluteOn(a, p);
  if (!abs) return false;
  const key = keyOf(a, abs);
  if (!rootKeys.some((r) => withinKey(a, key, r))) return false;
  for (const d of denyKeys) if (withinKey(a, key, d)) return false;
  if (a.os === "linux" && WSL_WINDOWS_HOME_DENY.test(key)) return false;
  return true;
}

/**
 * Whether an agent may watch the file at p: p is absolute, inside the session's repository root or working folder,
 * and not in agentDenyDirs. Paths compare by platform rules (case ignored on win32 and darwin, /System/Volumes/Data
 * folded on darwin). Lexical only, on this machine's home folder and environment; addWatch and openWatchedFile also
 * check the real path (agentRealPathAllowed).
 */
export function agentPathAllowed(p: string, roots: { repo_root: string | null; cwd: string | null }, platform: NodeJS.Platform): boolean {
  const a = adapterFor(platform);
  const rootKeys = [roots.repo_root, roots.cwd].filter((r): r is string => usableRoot(a, r)).map((r) => keyOf(a, absoluteOn(a, r) as string));
  return lexicalAllowed(a, p, rootKeys, agentDenyDirs({ platform }).map((d) => keyOf(a, d)));
}

/** The real path of p, resolving the longest existing prefix when p itself does not exist yet. */
function realish(a: PlatformAdapter, p: string, realpath: (p: string) => string): string {
  const api = a.pathApi;
  let cur = p;
  const rest: string[] = [];
  for (let n = 0; n < 256; n++) {
    try {
      const real = realpath(cur);
      return rest.length ? api.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = api.dirname(cur);
      if (parent === cur) return p;
      rest.push(api.basename(cur));
      cur = parent;
    }
  }
  return p;
}

/** The device and inode of what p names (symlinks followed), or null when nothing is there or it cannot be read. */
function fileId(p: string): string | null {
  try {
    const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
    return st ? `${st.dev}:${st.ino}` : null;
  } catch {
    return null;
  }
}

/** The deny folders of one host: their keys as written and as real paths, and the identity of those that exist. */
interface DenyFacts { keys: Set<string>; ids: Set<string> }

/**
 * Deny facts are kept for this long per host (real paths and identities of about 30 folders, so 30 to 60 file system
 * calls): the watchdog checks up to 100 watches a pass, and every check needs them. A deny folder as written is always
 * compared; one created, moved or replaced by a symlink is compared by its new real path and identity within 10 s.
 */
const DENY_CACHE_MS = 10_000;
const DENY_CACHE_MAX = 64;
const denyCache = new WeakMap<(p: string) => string, Map<string, { at: number; facts: DenyFacts }>>();

function denyFacts(a: PlatformAdapter, host: WatchPathHost, extraDeny: string[], realpath: (p: string) => string, identity: boolean): DenyFacts {
  const lexical = [...agentDenyDirs(host), ...extraDeny.map((d) => absoluteOn(a, d)).filter((d): d is string => !!d)];
  const cacheKey = `${a.os}\0${identity ? 1 : 0}\0${lexical.join("\0")}`;
  let byKey = denyCache.get(realpath);
  if (!byKey) denyCache.set(realpath, (byKey = new Map()));
  const now = Date.now();
  const hit = byKey.get(cacheKey);
  if (hit && now >= hit.at && now - hit.at < DENY_CACHE_MS) return hit.facts;
  const facts: DenyFacts = { keys: new Set(), ids: new Set() };
  for (const d of lexical) {
    facts.keys.add(keyOf(a, d));
    facts.keys.add(keyOf(a, realish(a, d, realpath)));
    const id = identity ? fileId(d) : null;
    if (id) facts.ids.add(id);
  }
  byKey.delete(cacheKey);
  if (byKey.size >= DENY_CACHE_MAX) byKey.delete(byKey.keys().next().value as string);
  byKey.set(cacheKey, { at: now, facts });
  return facts;
}

/** The containment rule for one check: the usable roots (as given and real) and the deny facts, worked out once. */
interface PathRule { a: PlatformAdapter; realpath: (p: string) => string; rootKeys: string[]; deny: DenyFacts; identity: boolean }

function pathRule(roots: (string | null | undefined)[], host: WatchPathHost, extraDeny: string[]): PathRule {
  const a = adapterFor(host.platform ?? process.platform);
  const realpath = host.realpath ?? nativeRealpath;
  // Identities are read from this machine's file system, so only when the rule is for this machine's platform.
  const identity = (host.platform ?? process.platform) === process.platform;
  const usable = roots.filter((r): r is string => usableRoot(a, r)).map((r) => absoluteOn(a, r) as string);
  // A root whose real path is a whole disk (a symlink to /) confines nothing: that real root is dropped.
  const all = [...usable, ...usable.map((r) => realish(a, r, realpath)).filter((r) => usableRoot(a, r))];
  return { a, realpath, rootKeys: [...new Set(all.map((r) => keyOf(a, r)))], deny: denyFacts(a, host, extraDeny, realpath, identity), identity };
}

/**
 * Whether p passes the rule. With `real` (p is a real path), each existing folder above p is also compared by device
 * and inode with the deny folders, so a second name for one of them (a bind mount, another spelling) is refused too.
 */
function ruleAllows(rule: PathRule, p: string, real: boolean): boolean {
  if (!lexicalAllowed(rule.a, p, rule.rootKeys, rule.deny.keys)) return false;
  if (!real || !rule.identity || rule.deny.ids.size === 0) return true;
  const api = rule.a.pathApi;
  let cur = absoluteOn(rule.a, p) as string;
  for (let n = 0; n < 256; n++) {
    const id = fileId(cur);
    if (id && rule.deny.ids.has(id)) return false;
    const parent = api.dirname(cur);
    if (parent === cur) return true;
    cur = parent;
  }
  return true;
}

/**
 * The full agent path rule: agentPathAllowed on p as given (against the roots and the deny list, each as given and as
 * its real path), and only when that passes, the same rule on p's real path, so a symlink inside the repository that
 * leads out of it is refused. A path that fails the first test is refused without the file system ever being asked
 * about it. extraDeny adds folders (addWatch adds the folder of the database it writes).
 */
export function agentRealPathAllowed(p: string, roots: (string | null | undefined)[], host: WatchPathHost = {}, extraDeny: string[] = []): boolean {
  const rule = pathRule(roots, host, extraDeny);
  const abs = absoluteOn(rule.a, p);
  if (!abs || !ruleAllows(rule, abs, false)) return false;
  return ruleAllows(rule, realish(rule.a, abs, rule.realpath), true);
}

/** The supervision homes to keep agents out of: the folder of this database, plus the configured homes (even relative). */
function supervisionHomes(db: Db): string[] {
  const out: string[] = [];
  const loc = db.location();
  if (loc) out.push(path.dirname(loc));
  for (const k of ["ALIGN_SUPERVISION_HOME", "ALIGN_HOME"]) {
    const v = process.env[k];
    if (v && !v.includes("\0")) out.push(path.resolve(v));
  }
  return out;
}

/** Whether a row's file target is the agent kind of target that the path rules confine. */
function confinedFileRow(row: Pick<WatchRow, "kind" | "created_by">): boolean {
  return (row.kind === "file_mtime" || row.kind === "file_regex") && !isHuman(row.created_by);
}

/** The path a row's target names, or null when the target has none. */
function targetPath(row: Pick<WatchRow, "target_json">): string | null {
  try {
    const p = (JSON.parse(row.target_json) as WatchTarget).path;
    return typeof p === "string" ? p : null;
  } catch {
    return null;
  }
}

/**
 * Whether the watchdog may read a watch's file now. Rows people added always may. A file watch an agent added is
 * checked again with agentRealPathAllowed against the root stored on the row (repo_root, the root the path was
 * accepted under) at the time of the read, because a symlink inside the repository can be swapped in after the watch
 * was accepted. This answers a question only: the watchdog reads a watched file through openWatchedFile (or
 * fileWatchState), which checks the path it actually opens.
 */
export function agentWatchPathOk(db: Db, row: Pick<WatchRow, "kind" | "created_by" | "repo_root" | "target_json">, host: WatchPathHost = {}): boolean {
  if (!confinedFileRow(row)) return true;
  const p = targetPath(row);
  return p !== null && agentRealPathAllowed(p, [row.repo_root], host, supervisionHomes(db));
}

export type OpenedWatchFile =
  | { ok: true; fd: number; stat: fs.Stats; path: string }
  | { ok: false; state: "absent" | "unreadable" | "refused" };

const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException)?.code;
const missing = (err: unknown): boolean => errCode(err) === "ENOENT" || errCode(err) === "ENOTDIR";

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    /* already closed */
  }
}

/** A failed open; noRead marks a file that is there but that this user may not read (EACCES, EPERM). */
type OpenFailure = { ok: false; state: "absent" | "unreadable" | "refused"; noRead?: true };

/**
 * Open p for reading without blocking (a named pipe cannot hang the watchdog) and keep it only when it is a regular
 * file. With noFollow, a symlink as the last component is refused (ELOOP) instead of followed.
 */
function openRegular(p: string, noFollow: boolean): OpenedWatchFile | OpenFailure {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ? fs.constants.O_NOFOLLOW ?? 0 : 0);
  let fd: number;
  try {
    fd = fs.openSync(p, flags);
  } catch (err) {
    if (missing(err)) return { ok: false, state: "absent" };
    if (noFollow && errCode(err) === "ELOOP") return { ok: false, state: "refused" };
    return errCode(err) === "EACCES" || errCode(err) === "EPERM" ? { ok: false, state: "unreadable", noRead: true } : { ok: false, state: "unreadable" };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isFile()) return { ok: true, fd, stat, path: p };
  } catch {
    /* unreadable below */
  }
  closeQuietly(fd);
  return { ok: false, state: "unreadable" };
}

/** The "<mtimeMs>:<size>" state of a regular file's stat. */
const mtimeState = (st: fs.Stats): string => `${st.mtimeMs}:${st.size}`;

/**
 * An opened (or refused) watch file, and for a file that is there but not readable, how to read its time and size
 * without opening it (file_mtime needs only those). An agent's row is checked the same way as an open: see statChecked.
 */
interface CheckedOpen { opened: OpenedWatchFile | OpenFailure; statOnly: (() => string) | null }

/** The state of the file p names, by stat (symlinks followed): for a person's row, which has no path rules. */
function statState(p: string): string {
  let st: fs.Stats | undefined;
  try {
    st = fs.statSync(p, { throwIfNoEntry: false });
  } catch (err) {
    return missing(err) ? "absent" : "unreadable";
  }
  if (!st) return "absent";
  return st.isFile() ? mtimeState(st) : "unreadable";
}

/**
 * The state of an agent's watch file by stat, for a file the open could not read (no read permission): the checked
 * real path must name a regular file (not a symlink, as O_NOFOLLOW would refuse), the watched path must still resolve
 * to that real path afterwards, and the real path must still name the same file (device and inode), so a folder above
 * it swapped for a symlink around the stat is "refused", as it is around an open. A file with more than one hard link
 * is "refused" too (see openWatchedFile).
 */
function statChecked(rule: PathRule, abs: string, real: string): string {
  const look = (): fs.Stats | undefined | null => {
    try {
      return fs.lstatSync(real, { throwIfNoEntry: false });
    } catch {
      return null;
    }
  };
  const first = look();
  if (first === null) return "unreadable";
  if (!first) return "absent";
  if (first.isSymbolicLink()) return "refused";
  if (!first.isFile()) return "unreadable";
  if (first.nlink > 1) return "refused";
  let again: string;
  try {
    again = rule.realpath(abs);
  } catch (err) {
    return missing(err) ? "absent" : "unreadable";
  }
  if (again !== real) return "refused";
  const now = look();
  if (now === null) return "unreadable";
  if (!now) return "absent";
  // Without an open descriptor, a replacement can reuse the inode between these two stats.
  // Only report a stable sample. A changing file can be sampled again on the next poll.
  if (now.size !== first.size || now.mtimeMs !== first.mtimeMs || now.ctimeMs !== first.ctimeMs || now.birthtimeMs !== first.birthtimeMs) return "refused";
  if (now.dev !== first.dev || now.ino !== first.ino || now.nlink > 1) return "refused";
  return mtimeState(now);
}

function openChecked(db: Db, row: Pick<WatchRow, "kind" | "created_by" | "repo_root" | "target_json">, host: WatchPathHost): CheckedOpen {
  const p = targetPath(row);
  if (p === null) return { opened: { ok: false, state: "unreadable" }, statOnly: null };
  if (!confinedFileRow(row)) return { opened: openRegular(p, false), statOnly: () => statState(p) };
  const refused: CheckedOpen = { opened: { ok: false, state: "refused" }, statOnly: null };
  const rule = pathRule([row.repo_root], host, supervisionHomes(db));
  const abs = absoluteOn(rule.a, p);
  if (!abs || !ruleAllows(rule, abs, false)) return refused;
  let real: string;
  try {
    real = rule.realpath(abs);
  } catch (err) {
    if (!missing(err)) return { opened: { ok: false, state: "unreadable" }, statOnly: null };
    return ruleAllows(rule, realish(rule.a, abs, rule.realpath), true) ? { opened: { ok: false, state: "absent" }, statOnly: null } : refused;
  }
  if (!ruleAllows(rule, real, true)) return refused;
  const opened = openRegular(real, true);
  if (!opened.ok) return { opened, statOnly: () => statChecked(rule, abs, real) };
  const fail = (state: "absent" | "unreadable" | "refused"): CheckedOpen => {
    closeQuietly(opened.fd);
    return { opened: { ok: false, state }, statOnly: null };
  };
  // More than one hard link: the opened file has another name, which can be outside the repository (a key file linked
  // into it), and no path check can tell. The count comes from the opened file itself (fstat), so it cannot be swapped.
  if (opened.stat.nlink > 1) return fail("refused");
  let again: string;
  try {
    again = rule.realpath(abs);
  } catch (err) {
    return fail(missing(err) ? "absent" : "unreadable");
  }
  if (again !== real) return fail("refused");
  let now: fs.Stats | undefined;
  try {
    now = fs.statSync(real, { throwIfNoEntry: false });
  } catch {
    return fail("unreadable");
  }
  if (!now) return fail("absent");
  if (now.dev !== opened.stat.dev || now.ino !== opened.stat.ino) return fail("refused");
  return { opened, statOnly: null };
}

/**
 * Open a watch's file for reading, safely. A person's row opens its path as given. An agent's row:
 * 1. the path as written must pass the rule (inside the row's root, outside the deny folders), with no file system call;
 * 2. its real path is resolved once, and that real path must pass the rule too, including the device and inode check
 *    of the folders above it (a path that does not exist is "absent" when its real location passes, else "refused");
 * 3. exactly that checked real path is opened, without blocking and without following a symlink in its last component
 *    (a symlink swapped in there is "refused"), and must be a regular file;
 * 4. after the open, the path must still resolve to the same real path, and that path must still name the opened file
 *    (same device and inode), so a folder above it swapped for a symlink around the open is "refused";
 * 5. the opened file must have exactly one hard link (fstat of the opened file). A file with a second name is
 *    "refused": a hard link inside the repository to a file elsewhere is the same file under an allowed name, and no
 *    path check can tell the two apart. This also refuses a harmless file that happens to have two names (a package
 *    manager's linked store, for example); a person can watch such a file.
 * The caller reads from fd and must close it. State "absent" when nothing is there, "refused" when the path rules say
 * no, "unreadable" otherwise (a folder, a pipe, no permission). Known limit: a file system that does not report link
 * counts (some network and FUSE mounts report 1 for every file) gets no protection from rule 5.
 */
export function openWatchedFile(db: Db, row: Pick<WatchRow, "kind" | "created_by" | "repo_root" | "target_json">, host: WatchPathHost = {}): OpenedWatchFile {
  const { opened } = openChecked(db, row, host);
  return opened.ok ? opened : { ok: false, state: opened.state };
}

/**
 * The state a file_mtime watch stores as its baseline (last_state_hash) and compares against, read through the same
 * checks as openWatchedFile so an agent's row is checked at read time: "<mtimeMs>:<size>" of the regular file,
 * "absent" when nothing is there, "refused" when the path rules say no, "unreadable" otherwise (a folder, a pipe). A
 * file this user may see but not read (a root:adm 0640 log, a write-only flag file) still has a time and a size: when
 * the open fails for lack of read permission, they come from a stat with the same checks (statChecked), so such a
 * watch still fires on a change. addWatch stores its baseline with this function, so the watchdog's first check
 * compares like with like.
 */
export function fileWatchState(db: Db, row: Pick<WatchRow, "kind" | "created_by" | "repo_root" | "target_json">, host: WatchPathHost = {}): string {
  const { opened, statOnly } = openChecked(db, row, host);
  if (opened.ok) {
    closeQuietly(opened.fd);
    return mtimeState(opened.stat);
  }
  return "noRead" in opened && opened.noRead && statOnly ? statOnly() : opened.state;
}

/**
 * The state of the file p names, as for a person's watch (symlinks followed, no path rules): "<mtimeMs>:<size>" of a
 * regular file (by stat when it may not be read), "absent" when nothing is there, "unreadable" otherwise (a folder, a
 * pipe). Equal to fileWatchState for a person's row.
 */
export function fileMtimeState(p: string): string {
  const o = openRegular(p, false);
  if (o.ok) {
    closeQuietly(o.fd);
    return mtimeState(o.stat);
  }
  return "noRead" in o && o.noRead ? statState(p) : o.state;
}

// ---------------------------------------------------------------------------------------------------------------
// Validation

function invalid(msg: string): never {
  throw new WatchError("invalid", msg);
}

interface SessionFacts { session_id: string; repo_root: string | null; cwd: string | null; workstream_id: string | null; mission_id: string | null }

function sessionFacts(db: Db, id: unknown, what: string): SessionFacts {
  if (typeof id !== "string" || id.length === 0 || id.length > SESSION_ID_MAX_CHARS) invalid(`${what} must be a session id.`);
  const row = stmt(db, "SELECT session_id, repo_root, cwd, workstream_id, mission_id FROM sessions WHERE session_id = ?").get(id as string) as SessionFacts | undefined;
  if (!row) throw new WatchError("unknown_session", `No session "${cleanText(id as string, 80)}".`);
  return row;
}

function optionalRoot(v: unknown, what: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length === 0 || v.length > ROOT_MAX_CHARS || v.includes("\0") || !path.isAbsolute(v)) invalid(`${what} must be an absolute path.`);
  return v as string;
}

function intIn(v: unknown, lo: number, hi: number, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lo || v > hi) invalid(`${what} must be a whole number from ${lo} to ${hi}.`);
  return v as number;
}

/**
 * True when `v` is a GitHub repository as a watch accepts it: "owner/name" with the owner and name rules above
 * (GH_OWNER, GH_NAME; a name is never "." or ".."). platform/gh.ts checks every repository with this again before it
 * reaches a command line, so the rule lives in one place.
 */
export function isGithubRepo(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const parts = v.split("/");
  return parts.length === 2 && GH_OWNER.test(parts[0]) && GH_NAME.test(parts[1]) && parts[1] !== "." && parts[1] !== "..";
}

function checkRepo(v: unknown): string {
  if (typeof v !== "string") return invalid("repo must be owner/name, for example sample-org/demo-repo.");
  const parts = (v as string).split("/");
  if (parts.length !== 2) invalid("repo must be owner/name, for example sample-org/demo-repo.");
  const [owner, name] = parts;
  if (!GH_OWNER.test(owner)) invalid("The repository owner must be a GitHub account name (letters, digits and hyphens).");
  if (!GH_NAME.test(name) || name === "." || name === "..") invalid("The repository name may use letters, digits, '.', '-' and '_', and cannot be '.' or '..'.");
  return v as string;
}

/** git files read for remotes: a `.git` file of a worktree, a `commondir` pointer, and a config file. */
const GIT_POINTER_MAX_BYTES = 4_096, GIT_CONFIG_MAX_BYTES = 256 * 1024;
/** Folders walked up from a session's folder looking for its `.git`. */
const GIT_WALK_MAX = 32;

/** A small text file's content, or null when it is missing, not a regular file, too large or unreadable. */
function readSmall(p: string, max: number): string | null {
  try {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > max) return null;
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/**
 * The git config file of the repository holding dir (dir or a folder above it): `.git/config`, or for a worktree (a
 * `.git` file "gitdir: <path>") the config of its common folder (the `commondir` pointer in the worktree's git folder).
 * Read from files only: no git subprocess. Null when there is none.
 */
function gitConfigPath(dir: string): string | null {
  let cur = path.resolve(dir);
  for (let n = 0; n < GIT_WALK_MAX; n++) {
    const dotGit = path.join(cur, ".git");
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(dotGit, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    if (st?.isDirectory()) return path.join(dotGit, "config");
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dotGit, GIT_POINTER_MAX_BYTES) ?? "");
      if (!m) return null;
      const gitDir = path.resolve(cur, m[1]);
      const common = readSmall(path.join(gitDir, "commondir"), GIT_POINTER_MAX_BYTES)?.trim();
      return path.join(common ? path.resolve(gitDir, common) : gitDir, "config");
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/** The remote URL schemes read, and the only hosts that count: github.com, and its SSH host on port 443. */
const REMOTE_SCHEMES = new Set(["https", "http", "ssh", "git", "git+ssh", "ssh+git"]);
const GITHUB_HOSTS = new Set(["github.com", "ssh.github.com"]);

/**
 * "owner/name" (lower case) of a github.com remote URL, or null. Forms: `https://github.com/owner/name(.git)`,
 * `ssh://git@github.com/owner/name`, `git://github.com/owner/name`, and the scp form `git@github.com:owner/name.git`.
 * The host is compared whole and without regard to letter case (a port may follow it), so `github.com.example.test`,
 * `notgithub.com`, `www.github.com`, a GitHub Enterprise host, and a URL whose user part is `github.com@` all give
 * null: the watchdog asks github.com through `gh`, so only a remote on github.com says the agent's work is in that
 * repository there.
 */
export function remoteRepo(url: string): string | null {
  const u = url.trim().replace(/^"(.*)"$/, "$1");
  const full = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/]+)\/(.+)$/i.exec(u);
  const scp = full ? null : /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(u);
  let host: string, rest: string;
  if (full) {
    if (!REMOTE_SCHEMES.has(full[1].toLowerCase())) return null;
    host = full[2].replace(/:\d{1,5}$/, "");
    rest = full[3];
  } else if (scp) {
    host = scp[1];
    rest = scp[2];
  } else return null;
  if (!GITHUB_HOSTS.has(host.toLowerCase())) return null;
  const parts = rest.replace(/\/+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, name] = parts.slice(-2);
  return GH_OWNER.test(owner) && GH_NAME.test(name) && name !== "." && name !== ".." ? `${owner}/${name}`.toLowerCase() : null;
}

/**
 * The repositories ("owner/name", lower case) that the github.com git remotes (url and pushurl of every [remote ...]
 * section) of the repositories holding these folders name. Any github.com remote counts, so a pull request against the
 * upstream of a fork is allowed; a remote on any other host counts for nothing (remoteRepo). Known limits: `[include]`
 * files and `url.<base>.insteadOf` rewrites are not read, so a remote written with a rewritten short form is not
 * seen; and an agent that can write its own repository's git config (any agent with a shell there) can add a
 * github.com remote first, so this check stops an agent from naming an unrelated repository in passing but is no
 * sandbox (the person's `gh` login still decides what can be read).
 */
function remoteRepos(dirs: (string | null)[]): Set<string> {
  const out = new Set<string>();
  for (const dir of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const cfg = gitConfigPath(dir);
    const text = cfg ? readSmall(cfg, GIT_CONFIG_MAX_BYTES) : null;
    if (!text) continue;
    let inRemote = false;
    for (const line of text.split(/\r?\n/)) {
      const sec = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"[^"]*")?\s*\]/.exec(line);
      if (sec) {
        const name = sec[1].toLowerCase();
        inRemote = name === "remote" || name.startsWith("remote.");
        continue;
      }
      const kv = inRemote ? /^\s*(?:url|pushurl)\s*=\s*(.+?)\s*$/i.exec(line) : null;
      const repo = kv ? remoteRepo(kv[1]) : null;
      if (repo) out.add(repo);
    }
  }
  return out;
}

function resolveWatchPath(raw: unknown, base: string | null): string {
  if (typeof raw !== "string" || raw.length === 0) invalid("path is required for a file watch.");
  const p = raw as string;
  if (p.includes("\0")) invalid("path contains a NUL character.");
  if (p.length > PATH_MAX_CHARS) invalid(`path is longer than ${PATH_MAX_CHARS} characters.`);
  if (!path.isAbsolute(p) && !base) invalid("path must be absolute.");
  const resolved = path.resolve(base ?? path.parse(p).root, p);
  if (resolved.length > PATH_MAX_CHARS) invalid(`path is longer than ${PATH_MAX_CHARS} characters.`);
  return resolved;
}

function defaultLabel(kind: WatchKind, t: WatchTarget): string {
  switch (kind) {
    case "pid": return `Process ${t.pid}`;
    case "file_mtime": return `Changes to ${path.basename(t.path ?? "")}`;
    case "file_regex": return `Text in ${path.basename(t.path ?? "")}`;
    case "github_pr": return `Pull request #${t.pr} in ${t.repo}`;
    case "github_ci": return `CI run ${t.run_id} in ${t.repo}`;
    case "session_done": return `Session ${t.session_id} finishes`;
    case "session_idle": return `Session ${t.session_id} goes idle`;
    case "cloud_vm_lease": return `${t.resource === "tpu" ? "TPU VM" : "Cloud VM"} ${(t.names ?? []).join(", ")}`;
    case "colab_lease": return "Colab notebook";
    default: return "Watch";
  }
}

function pollFor(kind: WatchKind): number {
  if (GITHUB_KINDS.includes(kind)) return GITHUB_POLL_MS;
  if (LEASE_KINDS.includes(kind)) return LEASE_POLL_MS;
  return LOCAL_POLL_MS;
}

/**
 * Add a watch. Validates the kind against the creator, the target, paths (agents: inside their repository or working
 * folder, never Align's folders or credential folders, checked on the path as given and, only when that passes, on
 * its real path; the root the path was accepted under is stored as the row's repo_root, for the read-time check), the
 * label, the notify channels and the lifetime; enforces the limits (100 active, 20 from agents, 20 GitHub, 30 from
 * Align itself); and inserts one active row with id "wt_" + 16 hex. A file_mtime watch records the file's current
 * state as its baseline. A cloud_vm_lease target may leave out the zone (the gcloud default zone was used) and may
 * carry since_ms, the time its create command started.
 * mission_id defaults to the mission of the creating session (else the wake session, else the watched session).
 * Agents (not_allowed otherwise): a pull request or CI watch must name a repository a git remote of their repository
 * or working folder names; the wake session must be their own session or another session of their own mission; and
 * auto_heal needs a creating session and no other wake session (the row's wake target is then the creating session).
 * Throws WatchError.
 */
export function addWatch(db: Db, w: AddWatchInput, now: number): WatchRow {
  return storeWatch(db, prepareWatch(db, w, now));
}

/**
 * A watch that passed every check of addWatch and is not stored yet: `row` is the row exactly as storeWatch will
 * insert it (its id, target, session and mission are final). Made only by prepareWatch.
 */
export interface PreparedWatch { readonly row: WatchRow }

/** The watches prepareWatch made and storeWatch has not stored: storeWatch takes no other object, and each one once. */
const prepared = new WeakSet<PreparedWatch>();

function activeCounts(db: Db, at: number): { total: number; agent: number; github: number; auto: number } {
  const c = stmt(db,
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(created_by IN ('agent_mcp','agent_cli')), 0) AS agent,
            COALESCE(SUM(kind IN ('github_pr','github_ci')), 0) AS github,
            COALESCE(SUM(created_by = 'auto_watcher'), 0) AS auto
       FROM watches WHERE status = 'active' AND expires_at > ?`).get(at) as { total: number; agent: number; github: number; auto: number };
  return { total: Number(c.total), agent: Number(c.agent), github: Number(c.github), auto: Number(c.auto) };
}

/** The limits of addWatch (100 active, 20 from agents, 20 GitHub, 30 from Align itself) for one more row of this kind and creator. */
function checkLimits(db: Db, kind: WatchKind, by: WatchCreator, at: number): void {
  const counts = activeCounts(db, at);
  if (counts.total >= MAX_ACTIVE_WATCHES) throw new WatchError("limit", `There are already ${MAX_ACTIVE_WATCHES} active watches. Cancel one first.`);
  if (isAgent(by) && counts.agent >= MAX_AGENT_WATCHES) throw new WatchError("limit", `Agents already have ${MAX_AGENT_WATCHES} active watches. Cancel one first.`);
  if (GITHUB_KINDS.includes(kind) && counts.github >= MAX_GITHUB_WATCHES) throw new WatchError("limit", `There are already ${MAX_GITHUB_WATCHES} active GitHub watches. Cancel one first.`);
  if (by === "auto_watcher" && counts.auto >= MAX_AUTO_WATCHES) throw new WatchError("limit", `Align already tracks ${MAX_AUTO_WATCHES} cloud VMs and notebooks. Cancel one first.`);
}

/**
 * Store a watch prepareWatch made: one active row, inserted as prepared, with the limits checked again in the same
 * transaction. Each prepared watch is stored once; anything else is refused (invalid). A caller that needs the
 * person's approval for the row (`align watch add --auto-heal`) asks between prepareWatch and storeWatch, and binds
 * the approval in the transaction that stores the row, so the watchdog never sees the row without it.
 */
export function storeWatch(db: Db, p: PreparedWatch): WatchRow {
  if (!p || typeof p !== "object" || !prepared.has(p)) invalid("A watch is stored once, from prepareWatch.");
  const r = p.row;
  return tx(db, () => {
    checkLimits(db, r.kind, r.created_by, r.created_at);
    stmt(db,
      `INSERT INTO watches (watch_id, mission_id, kind, label, target_json, repo_root, workstream_id, created_by, created_session_id,
                            poll_interval_ms, status, last_state_hash, last_state_summary, last_checked_at, trigger_reason, auto_heal,
                            heal_attempts, heal_sha, heal_sha_attempts, notify_channels_json, wake_target_mission_id, wake_target_session_id,
                            created_at, triggered_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, NULL, ?, 0, NULL, 0, ?, NULL, ?, ?, NULL, ?)`, // wake_target_mission_id: always NULL, see the header
    ).run(r.watch_id, r.mission_id, r.kind, r.label, r.target_json, r.repo_root, r.workstream_id, r.created_by, r.created_session_id, r.poll_interval_ms, r.last_state_hash,
      r.auto_heal, r.notify_channels_json, r.wake_target_session_id, r.created_at, r.expires_at);
    prepared.delete(p);
    return stmt(db, "SELECT * FROM watches WHERE watch_id = ?").get(r.watch_id) as unknown as WatchRow;
  });
}

/**
 * Every check of addWatch, with nothing written: the row as it would be stored (storeWatch stores it). The limits are
 * checked here too, so a caller that asks the person for something in between hears about a full table first.
 * Throws WatchError.
 */
export function prepareWatch(db: Db, w: AddWatchInput, now: number): PreparedWatch {
  if (!w || typeof w !== "object") invalid("A watch needs a kind and a target.");
  if (!Number.isFinite(now)) invalid("now must be a time.");
  const at = Math.trunc(now);
  const kind = w.kind;
  if (!KINDS.includes(kind)) invalid("Unknown watch kind.");
  const by = w.created_by;
  if (!CREATORS.includes(by)) invalid("Unknown watch creator.");
  if (kind === "cmd_exit") throw new WatchError("not_allowed", CMD_EXIT_UNSUPPORTED);
  if (LEASE_KINDS.includes(kind) && by !== "auto_watcher") throw new WatchError("not_allowed", "Cloud VM and Colab watches are registered by Align itself.");
  if (isAgent(by) && !AGENT_KINDS.includes(kind)) throw new WatchError("not_allowed", "Agents cannot add this kind of watch.");

  const raw = w.target as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("target must be an object.");
  const given = raw as Record<string, unknown>;
  const present = (k: string): boolean => given[k] !== undefined && given[k] !== null;
  for (const k of Object.keys(given)) if (present(k) && !KIND_FIELDS[kind].includes(k)) invalid(`${cleanText(k, 40)} does not apply to a ${kind} watch.`);

  const created = w.created_session_id == null ? null : sessionFacts(db, w.created_session_id, "created_session_id");
  const wake = w.wake_session_id == null ? null : sessionFacts(db, w.wake_session_id, "wake_session_id");
  // An agent's watch may wake only its own session or another session of its own mission: a watch is not a way to
  // steer sessions the agent could not message (D36 applies to what reaches another session, see the header).
  if (isAgent(by) && wake && wake.session_id !== created?.session_id && !(created?.mission_id && wake.mission_id === created.mission_id)) {
    throw new WatchError("not_allowed", "An agent can wake only its own session or another session of its own mission.");
  }
  const repoRoot = optionalRoot(w.repo_root, "repo_root") ?? created?.repo_root ?? null;
  const cwd = optionalRoot(w.cwd, "cwd") ?? created?.cwd ?? null;
  let workstream: string | null = null;
  if (w.workstream_id != null) {
    if (typeof w.workstream_id !== "string" || w.workstream_id.length === 0 || w.workstream_id.length > ROOT_MAX_CHARS) invalid("workstream_id must be text.");
    workstream = w.workstream_id;
  } else workstream = created?.workstream_id ?? null;

  // The normalized target: only the fields of this kind, validated, nothing else stored.
  const t: WatchTarget = {};
  let watched: SessionFacts | null = null;
  let baseline: string | null = null;
  let confinedRoot: string | null = null;
  switch (kind) {
    case "pid":
      t.pid = intIn(given.pid, 1, PID_MAX, "pid");
      break;
    case "file_mtime":
    case "file_regex": {
      const resolved = resolveWatchPath(given.path, cwd);
      if (!isHuman(by)) {
        // The root the path is accepted under is stored on the row (repo_root), so the read-time check
        // (agentWatchPathOk) confines the watch to the same folder later.
        const root = [repoRoot, cwd].find((r) => r && agentRealPathAllowed(resolved, [r], {}, supervisionHomes(db)));
        if (!root) {
          throw new WatchError("forbidden_path", "Agents can watch files only inside their own repository or working folder, and never in Align's folders or credential folders.");
        }
        confinedRoot = root;
      }
      t.path = resolved;
      // A folder, a pipe or a device has no lines to match and no state the watchdog can read (openWatchedFile opens
      // regular files only), so it is refused now instead of failing at every check. A path with nothing there yet is
      // fine: the watch waits for the file.
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(resolved, { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }
      if (st && !st.isFile()) invalid("A file watch needs a file, not a folder or a device.");
      // The same rule openWatchedFile applies at every read, answered now so the agent hears it once.
      if (st && !isHuman(by) && st.nlink > 1) throw new WatchError("forbidden_path", HARD_LINK_REFUSED);
      if (kind === "file_mtime") {
        // The same read the watchdog makes, so its first check compares like with like.
        baseline = fileWatchState(db, { kind, created_by: by, repo_root: confinedRoot, target_json: JSON.stringify({ path: resolved }) });
        break;
      }
      const hasContains = present("contains"), hasRegex = present("regex");
      if (hasRegex && !isHuman(by)) invalid("Agents can watch a file for literal text (contains) only, not a regular expression.");
      if (hasContains === hasRegex) invalid("A file_regex watch needs exactly one of contains or regex.");
      if (hasContains) {
        const c = given.contains;
        if (typeof c !== "string" || c.length === 0 || c.length > CONTAINS_MAX_CHARS) invalid(`contains must be 1 to ${CONTAINS_MAX_CHARS} characters.`);
        if (/[\0\r\n]/.test(c as string)) invalid("contains must be one line of text.");
        t.contains = c as string;
      } else {
        if (typeof given.regex !== "string") invalid("regex must be text.");
        safeRegex(given.regex as string);
        t.regex = given.regex as string;
      }
      break;
    }
    case "github_pr":
    case "github_ci":
      t.repo = checkRepo(given.repo);
      if (kind === "github_pr") t.pr = intIn(given.pr, 1, PR_MAX, "pr");
      else t.run_id = intIn(given.run_id, 1, Number.MAX_SAFE_INTEGER, "run_id");
      // align-d asks GitHub with the person's own `gh` login. An agent may point that login only at a repository its
      // own work is in (a git remote of its repository or working folder), so an agent without network or GitHub
      // access cannot read pull requests, check names or failed log tails of other repositories through it.
      if (isAgent(by) && !remoteRepos([repoRoot, cwd]).has(t.repo.toLowerCase())) {
        throw new WatchError("not_allowed", "Agents can watch pull requests and CI runs only of a repository that a git remote of their own repository names.");
      }
      break;
    case "session_done":
    case "session_idle":
      watched = sessionFacts(db, given.session_id, "session_id");
      t.session_id = watched.session_id;
      if (kind === "session_idle") t.idle_minutes = present("idle_minutes") ? intIn(given.idle_minutes, IDLE_MINUTES_MIN, IDLE_MINUTES_MAX, "idle_minutes") : IDLE_MINUTES_DEFAULT;
      break;
    case "cloud_vm_lease": {
      if (given.provider !== "gcp") invalid("provider must be gcp.");
      if (given.resource !== "instance" && given.resource !== "tpu") invalid("resource must be instance or tpu.");
      const names = given.names;
      if (!Array.isArray(names) || names.length === 0 || names.length > LEASE_NAMES_MAX || !names.every((n) => typeof n === "string" && GCE_NAME.test(n))) {
        invalid(`names must be 1 to ${LEASE_NAMES_MAX} Google Cloud resource names.`);
      }
      // The zone is optional: a create that names none uses the gcloud default zone, which the command line does not
      // show. Such a row stores no zone, and the watchdog's probe and stop command then name none either.
      if (present("zone") && (typeof given.zone !== "string" || !GCE_ZONE.test(given.zone))) invalid("zone must be a Google Cloud zone.");
      const project = given.project ?? null;
      if (project !== null && (typeof project !== "string" || !GCP_PROJECT.test(project))) invalid("project must be a Google Cloud project id.");
      Object.assign(t, { provider: "gcp", resource: given.resource, names: [...new Set(names as string[])] });
      if (present("zone")) t.zone = given.zone as string;
      t.project = project as string | null;
      // When the command that created the machines started (never later than the row itself). The watchdog's probe
      // counts a running machine as this lease's only when it was created at or after this time.
      if (present("since_ms")) t.since_ms = intIn(given.since_ms, 1, at, "since_ms");
      break;
    }
    case "colab_lease":
      if (typeof given.colab_url_sha !== "string" || !COLAB_SHA.test(given.colab_url_sha)) invalid("colab_url_sha must be 16 to 64 lower-case hex digits.");
      t.colab_url_sha = given.colab_url_sha as string;
      break;
  }

  if (w.auto_heal !== undefined && typeof w.auto_heal !== "boolean") invalid("auto_heal must be true or false.");
  const autoHeal = w.auto_heal === true;
  if (autoHeal && !GITHUB_KINDS.includes(kind)) invalid("Automatic fixes apply only to pull request and CI watches.");
  // An automatic fix is a forced, high-priority steer. One an agent asks for goes to that agent's own session only, so
  // the row names it as the wake target and the watchdog never picks another session for it. This function takes
  // `created_session_id` as given: the caller must know it for certain. The align_watch tool passes it for an
  // automatic fix only when the session's own hook recorded the call (engine/dispatch.ts provenCaller); a session
  // guessed from the client's harness and folder is not enough, since any client can name another session's.
  let wakeTarget = wake?.session_id ?? null;
  if (autoHeal && isAgent(by)) {
    if (!created || (wake && wake.session_id !== created.session_id)) {
      throw new WatchError("not_allowed", "An agent can ask for automatic fixes only for its own session.");
    }
    wakeTarget = created.session_id;
  }

  let channels: string[] = ["desktop", "terminal"];
  if (w.notify !== undefined) {
    if (!Array.isArray(w.notify) || w.notify.length === 0 || !w.notify.every((c) => (CHANNELS as readonly string[]).includes(c))) {
      invalid("notify must list one or more of desktop, terminal, slack.");
    }
    channels = CHANNELS.filter((c) => (w.notify as string[]).includes(c));
    // Slack is where the person approves held sends and answers Align's own prompts. A watch an agent adds carries a
    // label the agent wrote, so its notices stay on this computer.
    if (isAgent(by) && channels.includes("slack")) throw new WatchError("not_allowed", AGENT_SLACK_REFUSED);
  }

  const ttlMax = by === "agent_mcp" ? MCP_TTL_MAX_MS : TTL_MAX_MS;
  let ttl = DEFAULT_TTL_MS;
  if (w.ttl_ms !== undefined) {
    if (typeof w.ttl_ms !== "number" || !Number.isSafeInteger(w.ttl_ms) || w.ttl_ms < TTL_MIN_MS || w.ttl_ms > ttlMax) {
      invalid(by === "agent_mcp" ? "A watch an agent adds lasts from 1 minute to 72 hours." : "A watch lasts from 1 minute to 7 days.");
    }
    ttl = w.ttl_ms;
  }

  let mission: string | null = null;
  if (w.mission_id != null) {
    if (typeof w.mission_id !== "string" || !MISSION_ID.test(w.mission_id)) invalid("mission_id must look like ms_ followed by 16 hex digits.");
    mission = w.mission_id;
  } else mission = created?.mission_id ?? wake?.mission_id ?? watched?.mission_id ?? null;

  let label = "";
  if (w.label !== undefined && w.label !== null) {
    if (typeof w.label !== "string") invalid("label must be text.");
    label = cleanText(w.label, LABEL_MAX);
  }
  if (!label) label = cleanText(defaultLabel(kind, t), LABEL_MAX) || "Watch";

  checkLimits(db, kind, by, at);
  const row = {
    watch_id: `wt_${crypto.randomBytes(8).toString("hex")}`, mission_id: mission, kind, label, target_json: JSON.stringify(t), repo_root: confinedRoot ?? repoRoot,
    workstream_id: workstream, created_by: by, created_session_id: created?.session_id ?? null, poll_interval_ms: pollFor(kind), status: "active",
    last_state_hash: baseline, last_state_summary: null, last_checked_at: null, trigger_reason: null, auto_heal: autoHeal ? 1 : 0, heal_attempts: 0, heal_sha: null,
    heal_sha_attempts: 0, notify_channels_json: JSON.stringify(channels), wake_target_mission_id: null, wake_target_session_id: wakeTarget, created_at: at,
    triggered_at: null, expires_at: at + ttl,
  } satisfies WatchRow;
  const out: PreparedWatch = Object.freeze({ row: Object.freeze(row) });
  prepared.add(out);
  return out;
}

/** Why an agent's watch of a file with more than one hard link is refused (addWatch), in words safe to show an agent. */
export const HARD_LINK_REFUSED = "Agents cannot watch a file that has more than one hard link, because it can be a file outside their repository under a second name.";

/** Why a cmd_exit watch is refused, and the reason the watchdog gives a cmd_exit row it finds (failWatch). */
export const CMD_EXIT_UNSUPPORTED = "Command watches are not supported yet.";

/** Watches, newest first, filtered by status and creator (an empty list matches nothing). At most 1,000 rows. */
export function listWatches(db: Db, f: { status?: string[]; created_by?: WatchCreator[]; limit: number }): WatchRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.status !== undefined) {
    if (!Array.isArray(f.status) || !f.status.every((s) => (STATUSES as readonly string[]).includes(s))) invalid("Unknown watch status.");
    if (f.status.length === 0) return [];
    where.push(`status IN (${f.status.map(() => "?").join(",")})`);
    args.push(...f.status);
  }
  if (f.created_by !== undefined) {
    if (!Array.isArray(f.created_by) || !f.created_by.every((c) => CREATORS.includes(c))) invalid("Unknown watch creator.");
    if (f.created_by.length === 0) return [];
    where.push(`created_by IN (${f.created_by.map(() => "?").join(",")})`);
    args.push(...f.created_by);
  }
  if (typeof f.limit !== "number" || !Number.isSafeInteger(f.limit) || f.limit < 1) invalid("limit must be a positive whole number.");
  args.push(Math.min(f.limit, LIST_MAX));
  const sql = `SELECT * FROM watches${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, watch_id DESC LIMIT ?`;
  return stmt(db, sql).all(...args) as unknown as WatchRow[];
}

// ---- A person's automatic fix: the approval behind it (D34, verify on read) ---------------------------------------------
//
// A watch a person adds with auto_heal makes Align send a failing check's log to a session as Align's own forced
// message, and wake that session when active push is on (paid work), with none of the limits an agent's watch has
// (own session only, labelled as agent text, never pushed). `created_by = human_cli` says only that the command ran
// at a terminal with no agent marker, which an agent can arrange, and a program that writes the ledger can write the
// column itself. So the fix request needs the person's signed approval: `align watch add --auto-heal` asks for one
// (kind cli_override, command watch_auto_heal), binds it to "watch_auto_heal:<watch id>", and the watchdog sends a
// person's fix request only while watchHealConfirmed holds for the row as it now is. Without it the watch still
// tells the person about the failure; it asks no session for anything.

/** The cli_override command of `align watch add --auto-heal` run by a person, and what its confirmation is bound to. */
export const WATCH_HEAL_COMMAND = "watch_auto_heal";
export const watchHealBinding = (watch_id: string): string => `${WATCH_HEAL_COMMAND}:${watch_id}`;

type HealFields = Pick<WatchRow, "watch_id" | "kind" | "target_json" | "wake_target_session_id" | "mission_id">;

/** The SHA-256 the approval carries: this watch, what it watches, and the session or mission its fix requests go to. */
export function watchHealSha256(row: HealFields): string {
  return crypto.createHash("sha256").update(canonicalJson({
    v: 1, watch_id: row.watch_id, kind: row.kind, target: row.target_json, session: row.wake_target_session_id ?? null, mission: row.mission_id ?? null,
  })).digest("hex");
}

/** What the person is asked to confirm. The statement is fixed words plus the watch's own validated target. */
export function watchHealRequest(row: HealFields): RelaxRequest {
  let what = "a CI run";
  try {
    const t = JSON.parse(row.target_json) as WatchTarget;
    what = row.kind === "github_pr" ? `pull request ${Number(t.pr)} of ${String(t.repo)}` : `CI run ${Number(t.run_id)} of ${String(t.repo)}`;
  } catch {
    /* the fixed words above */
  }
  const to = row.wake_target_session_id ? `session ${cleanText(row.wake_target_session_id, 80)}` : "the newest session of this folder's mission";
  return {
    kind: "cli_override",
    what: relaxWhat("cli_override", { command: WATCH_HEAL_COMMAND, target: row.watch_id, sha256: watchHealSha256(row) }),
    statement: `Let Align ask a session to fix failing checks on ${what}? Align sends the failing check's log to ${to} as its own message and may wake that session, which uses your plan or credit, `
      + `at most ${AUTO_HEAL_MAX_PER_SHA} times per commit and ${AUTO_HEAL_MAX_TOTAL} times in all.`,
  };
}

/**
 * Verify on read: whether the person's signed approval stands behind this row's automatic fix as the row now is (its
 * target, its session and its mission are in the signed hash, so a row edited afterwards is not covered). False with
 * no verifier. Never throws.
 */
export function watchHealConfirmed(db: Db, verifier: ProofVerifier | null, row: HealFields): boolean {
  if (!verifier || typeof row?.watch_id !== "string" || !WATCH_ID.test(row.watch_id)) return false;
  try {
    const id = newestBoundConfirmation(db, "cli_override", watchHealBinding(row.watch_id));
    if (!id) return false;
    const sha = watchHealSha256(row);
    return confirmationCovers(db, verifier, id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === WATCH_HEAL_COMMAND && o.target === row.watch_id && o.sha256 === sha;
    });
  } catch {
    return false;
  }
}

// ---- Cancelling a watch a person set, or a lease: the approval behind it (D46) ---------------------------------------
//
// Cancelling a watch a person set, or one Align keeps on a cloud VM or a notebook (auto_watcher), removes a protection
// the person relies on: nothing tells them about that pull request, file or paid machine any more, and nothing
// registers a lease again. A terminal alone is not proof of a person (an agent passes it under a pseudo-terminal with
// its markers removed), so `align watch cancel` asks for the person's signed approval for such a row (kind cli_override,
// command watch_cancel), bound to "watch_cancel:<watch id>" in the transaction that cancels it. No command shortens a
// watch, so cancelling is the only way to loosen one. An agent's own watch, and a watch that already ended or is past
// its end time, takes no approval.

/** The cli_override command of `align watch cancel` for a watch a person set or a lease, and what its confirmation is bound to. */
export const WATCH_CANCEL_COMMAND = "watch_cancel";
export const watchCancelBinding = (watch_id: string): string => `${WATCH_CANCEL_COMMAND}:${watch_id}`;

type CancelFields = Pick<WatchRow, "watch_id" | "kind" | "label" | "target_json" | "created_by" | "created_at">;

/** Whether a person cancelling this row needs their approval key as well as the terminal (D46): an active, unexpired row an agent did not add. */
export function cancelNeedsKey(row: Pick<WatchRow, "created_by" | "status" | "expires_at">, now: number): boolean {
  return row.status === "active" && Number(row.expires_at) > now && !isAgent(row.created_by);
}

/** The SHA-256 the cancel approval carries: this watch, what it watches, who set it and when. */
export function watchCancelSha256(row: CancelFields): string {
  return crypto.createHash("sha256").update(canonicalJson({
    v: 1, watch_id: row.watch_id, kind: row.kind, target: row.target_json, created_by: row.created_by, created_at: Math.trunc(Number(row.created_at)),
  })).digest("hex");
}

/** What the person is asked to confirm. Fixed words plus the watch's own id and its label, cleaned and clipped. */
export function watchCancelRequest(row: CancelFields): RelaxRequest {
  const label = cleanText(String(row.label ?? ""), 80) || "a watch";
  const statement = row.created_by === "auto_watcher"
    ? `Cancel the watch Align keeps on "${label}" (${row.watch_id})? Align will no longer tell you when that machine or notebook is left running.`
    : `Cancel the watch "${label}" (${row.watch_id}) that a person set? Align will no longer check it or tell you when it changes.`;
  return { kind: "cli_override", what: relaxWhat("cli_override", { command: WATCH_CANCEL_COMMAND, target: row.watch_id, sha256: watchCancelSha256(row) }), statement };
}

/** Why an agent's watch cannot name Slack. */
export const AGENT_SLACK_REFUSED = "A watch an agent adds can notify on the desktop and in the terminal only, not on Slack.";
/** Why an agent cannot cancel a watch a person set, or one Align keeps on a cloud VM or a notebook. */
export const CANCEL_PERSON_ONLY = "A watch a person set can only be cancelled by a person.";
export const CANCEL_LEASE_PERSON_ONLY = "Align keeps this watch on a cloud VM or a notebook so that you hear when one is left running. Only a person can cancel it.";

/**
 * Cancel an active watch and return the row (a finished watch is returned unchanged). People may cancel any watch;
 * agents only watches agents added. Cancelling a person's watch removes oversight, and so does cancelling a watch
 * Align keeps on a paid machine (auto_watcher): it is what tells the person a VM is still running after the work
 * stopped, and nothing registers it again. Align (auto_watcher) cancels only its own.
 */
export function cancelWatch(db: Db, watch_id: string, by: WatchCreator, now: number): WatchRow {
  if (!CREATORS.includes(by)) invalid("Unknown watch creator.");
  if (typeof watch_id !== "string" || !WATCH_ID.test(watch_id)) throw new WatchError("not_found", "No such watch.");
  void now;
  return tx(db, () => {
    const row = stmt(db, "SELECT * FROM watches WHERE watch_id = ?").get(watch_id) as unknown as WatchRow | undefined;
    if (!row) throw new WatchError("not_found", `No watch ${watch_id}.`);
    if (isAgent(by) && !isAgent(row.created_by)) {
      throw new WatchError("not_allowed", row.created_by === "auto_watcher" ? CANCEL_LEASE_PERSON_ONLY : CANCEL_PERSON_ONLY);
    }
    if (by === "auto_watcher" && row.created_by !== "auto_watcher") throw new WatchError("not_allowed", "Align can only cancel watches it added itself.");
    if (row.status !== "active") return row;
    const note = isHuman(by) ? "Cancelled by a person." : isAgent(by) ? "Cancelled by an agent." : "Cancelled by Align.";
    stmt(db, "UPDATE watches SET status = 'cancelled', last_state_summary = ? WHERE watch_id = ? AND status = 'active'").run(note, watch_id);
    return stmt(db, "SELECT * FROM watches WHERE watch_id = ?").get(watch_id) as unknown as WatchRow;
  });
}

/**
 * Active, unexpired watches due for a check at `now` (never checked, or last checked at least poll_interval_ms ago),
 * least recently checked first, through the partial index watches_active. At most `limit` (capped at 1,000).
 */
export function dueWatches(db: Db, now: number, limit: number): WatchRow[] {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) invalid("limit must be a positive whole number.");
  const at = Math.trunc(now);
  return stmt(db, DUE_WATCHES_SQL).all(at, at, Math.min(limit, LIST_MAX)) as unknown as WatchRow[];
}

/** The query dueWatches runs (parameters: now, now, limit), exported so a test can check its plan uses watches_active. */
export const DUE_WATCHES_SQL = `SELECT * FROM watches
      WHERE status = 'active' AND (last_checked_at IS NULL OR last_checked_at <= ? - poll_interval_ms) AND expires_at > ?
      ORDER BY last_checked_at LIMIT ?`;

/** Mark every active watch past its end time as expired; returns how many. */
export function expireWatches(db: Db, now: number): number {
  return Number(stmt(db, "UPDATE watches SET status = 'expired' WHERE status = 'active' AND expires_at <= ?").run(Math.trunc(now)).changes);
}

/**
 * Record a check of an active watch: its new state hash and a one-line summary (scrubbed, at most 200 characters; never
 * file text). A watch that is no longer active is left alone.
 */
export function recordCheck(db: Db, watch_id: string, r: { state_hash: string; summary: string; now: number }): void {
  if (typeof r?.state_hash !== "string") invalid("state_hash must be text.");
  stmt(db, "UPDATE watches SET last_state_hash = ?, last_state_summary = ?, last_checked_at = ? WHERE watch_id = ? AND status = 'active'")
    .run(r.state_hash.slice(0, STATE_HASH_MAX), cleanText(String(r.summary ?? ""), SUMMARY_MAX), Math.trunc(r.now), watch_id);
}

/**
 * Record that an active watch fired. Terminal: the watch becomes 'triggered' and is not checked again. Not terminal
 * (a pull request whose CI passed or failed but which is still open): the watch stays active and keeps its schedule.
 * The reason is scrubbed and at most 300 characters. A watch that is no longer active is left alone.
 */
export function triggerWatch(db: Db, watch_id: string, reason: string, terminal: boolean, now: number): void {
  const why = cleanText(String(reason ?? ""), REASON_MAX);
  const at = Math.trunc(now);
  if (terminal) {
    stmt(db, "UPDATE watches SET status = 'triggered', trigger_reason = ?, triggered_at = ?, last_checked_at = ? WHERE watch_id = ? AND status = 'active'")
      .run(why, at, at, watch_id);
  } else {
    stmt(db, "UPDATE watches SET trigger_reason = ?, triggered_at = ?, last_checked_at = ? WHERE watch_id = ? AND status = 'active'").run(why, at, at, watch_id);
  }
}

/**
 * Mark an active watch failed: one the watchdog can never check, such as a cmd_exit row written straight into the
 * table (CMD_EXIT_UNSUPPORTED). The reason is scrubbed, one line, at most 300 characters. A watch that is no longer
 * active is left alone. Returns whether the row changed.
 */
export function failWatch(db: Db, watch_id: string, reason: string, now: number): boolean {
  const why = cleanText(String(reason ?? ""), REASON_MAX) || "The watch could not be checked.";
  const at = Math.trunc(now);
  return Number(stmt(db, "UPDATE watches SET status = 'failed', trigger_reason = ?, triggered_at = ?, last_checked_at = ? WHERE watch_id = ? AND status = 'active'")
    .run(why, at, at, watch_id).changes) > 0;
}

/** A head commit id as GitHub reports it: 7 to 64 hex digits (stored lower case). */
const HEAD_SHA = /^[0-9a-f]{7,64}$/;

/** What recordHeal decided: whether this fix may be sent, and the counts after it (per this commit, and in total). */
export interface HealCount { allowed: boolean; sha_attempts: number; total: number }

/**
 * Count one automatic CI fix for head commit `sha` of an active auto_heal pull request or CI watch, or refuse it. One
 * UPDATE does the check and the count, so two passes can never both take the last fix: a new head commit (heal_sha
 * differs) starts its own count at zero, and the fix is refused once this commit has had AUTO_HEAL_MAX_PER_SHA fixes
 * or the watch AUTO_HEAL_MAX_TOTAL. On allowed, heal_sha is the commit and both counts went up by one. Call it inside
 * the same tx() as the steer that sends the fix, so a failed steer takes the count back. sha_attempts is the count for
 * `sha` (zero when the row still holds an older commit). Throws WatchError("invalid") for a bad sha and
 * WatchError("not_found") for an unknown watch.
 */
export function recordHeal(db: Db, watch_id: string, sha: string, now: number): HealCount {
  const head = typeof sha === "string" ? sha.toLowerCase() : "";
  if (!HEAD_SHA.test(head)) invalid("sha must be a commit id of 7 to 64 hex digits.");
  void now;
  return tx(db, () => {
    const changed = Number(stmt(db,
      `UPDATE watches
          SET heal_sha_attempts = CASE WHEN heal_sha IS ? THEN heal_sha_attempts + 1 ELSE 1 END,
              heal_sha = ?,
              heal_attempts = heal_attempts + 1
        WHERE watch_id = ? AND status = 'active' AND auto_heal = 1 AND kind IN ('github_pr','github_ci')
          AND heal_attempts < ?
          AND (CASE WHEN heal_sha IS ? THEN heal_sha_attempts ELSE 0 END) < ?`,
    ).run(head, head, watch_id, AUTO_HEAL_MAX_TOTAL, head, AUTO_HEAL_MAX_PER_SHA).changes);
    const row = stmt(db, "SELECT heal_sha, heal_sha_attempts, heal_attempts FROM watches WHERE watch_id = ?").get(watch_id) as
      { heal_sha: string | null; heal_sha_attempts: number; heal_attempts: number } | undefined;
    if (!row) throw new WatchError("not_found", "No such watch.");
    return { allowed: changed > 0, sha_attempts: row.heal_sha === head ? Number(row.heal_sha_attempts) : 0, total: Number(row.heal_attempts) };
  });
}
