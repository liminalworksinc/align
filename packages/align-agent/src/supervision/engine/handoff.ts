// Handoff packets (spec 5.1): what a new session on a mission needs to know, built only from Align's own records and
// the repository's files, capped at 2,400 bytes of JSON and 2,200 characters of Markdown.
//
// Four sections, kept apart so a model can tell them apart:
//   constraints      locks and switches the person set (scope mode, Mission Pass, a call, boundaries, lanes), and
//                    the mission's check command with who chose it (verifySourceLabel after the proof check)
//   source_verified  what Align saw happen: HEAD, commits, the last check, edited files, sends and pushes
//   unresolved       what is still open: failing spans, shared files, thrashing files, questions, dispatches
//   agent_reported   what the agents themselves said (objective, latest replies): never verified
// Every free-text string is secret-scrubbed, has home paths shown as ~, has control characters, em dashes and
// envelope tags neutralized, and is clipped. The Markdown puts free text, the mission's own title, folder and branch
// included, inside two untrusted() envelopes (repo_and_logs, agent_reported), starts with HANDOFF_HEADER and ends with
// HANDOFF_DIRECTIVE.
//
// This module is the only writer of handoff_packets (D13). Builds are read-only, run no child process and touch no
// network. Hooks never build a packet (D2): align-d's refresh loop does, and the hook only reads the stored one. The
// Proof Gate's pass path (PR 4) marks a stored packet's last passing check through markSourceVerified.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { foldLookAlikes } from "../confusables.ts";
import { SCRUB_PREFIX_CHARS, scrubText } from "../scrub.ts";
import { redactSecrets, stripUnsafeText } from "./text-checks.ts";
import { DAY, iso, type ResolvedWindow } from "../time.ts";
import { neutralizeEnvelopeTags, untrusted } from "../untrusted.ts";
import { branchSha, gitCommonDirFor, gitDirFor, headSha, resolveRepo } from "../workstream.ts";
import { knownWorkstreamId } from "./workstream-name.ts";
import { LIST_ACTIONS_MAX, listActionsByResult, resultAt } from "./actions.ts";
import { looksOnly } from "./commands.ts";
import { harnessLabel } from "./mailbox.ts";
import type { ProofVerifier } from "./confirm.ts";
import { getMission, MISSION_ID, repoMissionKey, touchMission, type MissionRow } from "./missions.ts";
import { dbProofVerifier, missionConstraints, type ModeName } from "./modes.ts";
import { besideText, checkTail, checkoutName, checkoutsText, latestOutcome, otherCheckText, partialRecordFor, partialText, verificationFor, type Failure, type Where } from "./status.ts";
import { effectiveVerifySource, verifySourceLabel } from "./verify-gate.ts";

export const PACKET_JSON_MAX_BYTES = 2400;
export const PACKET_MD_MAX_CHARS = 2200;
export const HANDOFF_HEADER = "[Align handoff]";
export const HANDOFF_DIRECTIVE =
  "[Align Handoff: recorded mission state above. Do not grep raw ~/.claude, ~/.codex, or antigravity transcripts unless explicitly asked.]";
/** Every section reads the 24 hours that end at the build time. */
export const HANDOFF_WINDOW_MS = DAY;
/** The only packet_key form written (B7). */
export const packetKey = (mission_id: string): string => `ms:${mission_id}`;

export interface HandoffPacketV1 {
  v: 1;
  mission: { id: string; title: string; repo: string | null; branch: string | null; status: string };
  /** ISO time of the build. Left out of packet_sha256, so a rebuild with nothing new keeps the same sha. */
  as_of: string;
  constraints: {
    scope_mode: string | null;
    mission_pass_until: string | null;
    on_a_call: boolean | null;
    /** permanent_boundaries kinds, max 12 */
    boundaries: string[];
    /** live lanes (active or verified), max 3 */
    lanes: { name: string; leases: string[]; port: string | null }[];
    /**
     * The mission's check command and who chose it, after the person's proof is checked (checkSourceFor). Left out
     * when the mission has no check command, so packets of missions without one keep their bytes.
     */
    check?: { command: string; source: CheckSource } | null;
  };
  source_verified: {
    /** short sha read from refs or packed-refs */
    head: string | null;
    /** Align-observed commits, newest first, max 3 */
    commits: { sha: string; subject: string; at: string }[];
    last_check: { command: string | null; exit_code: number | null; status: "ok" | "error"; at: string; tail: string | null } | null;
    verification_state: "check_passed" | "failing" | "stuck_loop" | "unverified" | "idle";
    /** A check since the last edit that proves nothing: no result Align saw, or `no_result_why`. Left out when there is none. */
    no_result?: string;
    no_result_why?: "no_tests" | "failures_in_output";
    /** Checks that do not decide the state (status.ts besideText). Left out when there are none. */
    does_not_count?: string;
    /**
     * Its checkouts by state ("1 failing, 2 with checks passed", empty for one its sessions only reached into), the one
     * the state and last_check are about, and the newest check in another when that one has none. Left out when it
     * worked in its own checkout only.
     */
    checkouts?: { states: string; last_check_from: string | null; other_check?: string };
    /** All it did was in checkouts that landed, were dropped or were removed since. Left out otherwise. */
    checkout_over?: true;
    /** What this record lacks (status.ts partialText, or that align-d is off and since when). Left out when nothing is missing. */
    not_recorded?: string;
    /** newest edited files, ~ paths, harness tags, max 8 */
    files: { path: string; by: string[] }[];
    /** external_actions, newest first, max 3 */
    receipts: { channel: string; to: string; status: string; at: string }[];
  };
  unresolved: {
    failing: string[];
    collisions: string[];
    thrashing: string[];
    escalations: string[];
    /** How many questions wait on the goal's owner, who answers in the workspace. Left out when none does. */
    owner_questions?: number;
    dispatches: string[];
  };
  agent_reported: {
    objective: string | null;
    /** max 3, each at most 200 chars */
    summaries: { harness: string; at: string; text: string }[];
  };
}

/**
 * Who chose a mission's check command, as a packet says it: verifySourceLabel of the effective source, with "chosen by
 * you" read as "chosen by the person", because an agent reads the packet.
 */
export type CheckSource = "chosen by the person" | "chosen by an agent" | "from the repository file";
const CHECK_SOURCES: ReadonlySet<string> = new Set<CheckSource>(["chosen by the person", "chosen by an agent", "from the repository file"]);

export interface BuiltPacket {
  packet: HandoffPacketV1;
  json: string;
  md: string;
  sha256: string;
  bytes: number;
  /** Row columns materializeHandoff stores next to the packet. */
  workstream_id: string | null;
  repo_root: string | null;
  git_branch: string | null;
  /** The newest last_active_at of the mission's sessions, or null when it has none. */
  last_active_at: number | null;
}

export interface StoredPacket {
  mission_id: string;
  workstream_id: string | null;
  packet_json: string;
  packet_md: string;
  packet_sha256: string;
  dirty: number;
  updated_at: number;
}

// ---- text ----------------------------------------------------------------------------------------------------------

/** C0 and C1 controls, line and paragraph separators, and bidi overrides: never inside a packet string. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Clip to n code points (never splitting a surrogate pair), marking the cut with "...". */
function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  const cps = Array.from(s);
  if (cps.length <= n) return s;
  return cps.slice(0, Math.max(0, n - 3)).join("").trimEnd() + "...";
}

/** Clip from the start (paths: the file name is at the end). */
function clipStart(s: string, n: number): string {
  if (s.length <= n) return s;
  const cps = Array.from(s);
  if (cps.length <= n) return s;
  return "..." + cps.slice(cps.length - Math.max(0, n - 3)).join("").trimStart();
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Lookbehind: right after a command-line option written with no space before its path ("cc -I/Users/x/include",
 * "-L/home/x/lib", "-o/Users/x/out"), the option starting a word. A path there is masked like one after a space.
 */
export const AFTER_OPTION = String.raw`(?<=(?:^|[\s"'=])--?[A-Za-z][A-Za-z0-9_-]*)`;
/** The same for a drive path, which Windows tools also take after a "/" option ("cl /IC:\x", "/FoC:\x"). */
export const AFTER_WIN_OPTION = String.raw`(?<=(?:^|[\s"'=])(?:--?|/)[A-Za-z][A-Za-z0-9_]*)`;

/**
 * A Windows home folder ("C:\\Users\\<name>") as a pattern for every way it shows up in text: either separator, a
 * doubled backslash (JSON), any letter case (Windows paths ignore case), the forms Git Bash ("/c/Users/<name>")
 * and WSL ("/mnt/c/Users/<name>") print, and right after an option letter. Null for any other home.
 */
function windowsHome(home: string): RegExp | null {
  const m = /^([A-Za-z]):[\\/]+(.+?)[\\/]*$/.exec(home);
  if (!m) return null;
  const parts = m[2].split(/[\\/]+/).filter(Boolean).map(escapeRe);
  if (!parts.length) return null;
  const sep = "(?:[\\\\/]{1,2})";
  const drive = `(?:(?<![A-Za-z0-9])|${AFTER_WIN_OPTION})${m[1]}:${sep}`;
  const mounted = `(?:(?<![A-Za-z0-9._~-])|${AFTER_OPTION})/(?:mnt/)?${m[1]}/`;
  return new RegExp(`(?:${drive}|${mounted})${parts.join(sep)}(?![A-Za-z0-9._-])`, "gi");
}

/**
 * The home folder packet text and peer messages are masked against (~): the account's own folder, the same on every
 * path that builds or masks one (align-d's refresh loop and dispatch tick, the CLI, the MCP tools), so a packet's text
 * and sha never depend on which of them built it. POSIX: HOME (what os.homedir() reads), else os.homedir(). win32:
 * USERPROFILE (what os.homedir() reads there), never HOME, which Git for Windows and other tools point at other folders.
 */
export function packetHome(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  return (platform === "win32" ? env.USERPROFILE : env.HOME) || os.homedir();
}

/**
 * Home-folder paths shown as ~ (no account name in a packet): `<home>/x` is `~/x`, the bare folder is `~`, also right
 * after an option letter ("-I~/include"). A home given with a trailing separator ("/Users/x/" from a HOME set that way)
 * is matched without it, and a home folder's path that sits inside a longer path ("/Volumes/Backup/Users/x/...", a copy
 * of the folder) is left as it is.
 */
export function homeless(text: string, home: string = packetHome()): string {
  const h = String(home ?? "").replace(/[\\/]+$/, "");
  if (!h || h.length < 2 || /^[A-Za-z]:$/.test(h)) return text;
  const win = windowsHome(h);
  if (win) return text.replace(win, "~");
  if (!text.includes(h)) return text;
  return text.replace(new RegExp(`(?:(?<![A-Za-z0-9._~-])|${AFTER_OPTION})${escapeRe(h)}(?![A-Za-z0-9._-])`, "g"), "~");
}

/**
 * Characters that show nothing: every Unicode Default_Ignorable_Code_Point (zero-width spaces and joiners, the word
 * joiner, soft hyphen, byte order mark, the combining grapheme joiner, the Hangul fillers, variation selectors, tag
 * characters, the Mongolian vowel separator) and the bidi controls. Removed from agent-written text before it is checked
 * for posing headers, so "[Al<U+200B>ign supervisor" or "[<U+3164>Align supervisor" cannot slip past the check.
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u180e\u202a-\u202e\u2066-\u2069]/gu;

/** A blank between header words: any space (\s) or the braille blank (U+2800), which shows as a space and is not \s. */
const GAP = String.raw`[\s\u2800]`;
/**
 * An opening bracket, or a look-alike a model could read as one: fullwidth, lenticular, white lenticular, white square,
 * tortoise shell, white square bracket (mathematical) and the square bracket with quill.
 */
const OPEN_BRACKET = String.raw`[[\uff3b\u3010\u3016\u301a\u3014\u27e6\u2045]`;
/** Closing counterparts of OPEN_BRACKET, mapped by names shown outside the envelopes (ident). */
const CLOSE_BRACKET = /[\]\uff3d\u3011\u3017\u301b\u3015\u27e7\u2046]/g;
const ANY_OPEN_BRACKET = new RegExp(OPEN_BRACKET, "g");

/**
 * Text that reads like one of Align's own message headers, matched in the folded text (confusables.ts foldLookAlikes:
 * letter case, fullwidth and accented letters, and Cyrillic, Greek and other look-alike letters all folded): "[Align"
 * followed by anything but a letter or digit, which covers every note header Align's hooks write ("[Align]", "[Align
 * goal context]", "[Align: ...", "[Align supervisor ...", "[Align handoff]", "[Align Handoff: ...]"), with an I or a 1
 * read as the l or the i; and "[Message from another agent session". Any run of blanks (GAP: a doubled space, a
 * no-break space, a tab, the braille blank) may sit between and around the words, and the bracket may be any
 * OPEN_BRACKET look-alike. The bracket is what defuseHeaders (also engine/dispatch.ts peerText) replaces, so
 * agent-written text can never pose as the supervisor, one of Align's notes, a handoff or its closing directive. It
 * matches only folded text, so it is not exported: callers use defuseHeaders.
 */
const POSING_HEADER = new RegExp(
  `${OPEN_BRACKET}(?=${GAP}*(?:a[il1|][il1|]gn(?![\\p{L}\\p{N}])|message${GAP}+from${GAP}+another${GAP}+agent${GAP}+session))`,
  "gu",
);

/**
 * Agent-written text with invisible characters removed and anything that reads like one of Align's own headers
 * defused: its opening bracket becomes "(". Only that bracket changes; the rest of the text is left as it was.
 */
export function defuseHeaders(text: string): string {
  const t = text.replace(INVISIBLE, "");
  // Plain ASCII text with no "[" has no header to defuse, and needs no fold.
  if (!t.includes("[") && /^[\x00-\x7f]*$/.test(t)) return t;
  const { folded, at } = foldLookAlikes(t);
  const hits = new Set<number>();
  for (const m of folded.matchAll(POSING_HEADER)) hits.add(at[m.index]);
  if (!hits.size) return t;
  let out = "";
  for (let i = 0; i < t.length; ) {
    const n = String.fromCodePoint(t.codePointAt(i)!).length;
    out += hits.has(i) ? "(" : t.slice(i, i + n);
    i += n;
  }
  return out;
}

/**
 * A name that is not Align's own, shown in Align's text (a mission title, a folder or branch name): every square bracket
 * and look-alike becomes a round one, so the name can never read like one of Align's bracketed headers or quote a
 * message id the way they do (mailbox.ts quotedMessageIds). Invisible characters are removed first.
 */
export function unbracket(text: string): string {
  return text.replace(INVISIBLE, "").replace(ANY_OPEN_BRACKET, "(").replace(CLOSE_BRACKET, ")");
}

/**
 * A packet string: scrubbed for secrets (redactSecrets: the scrub.ts patterns plus webhook URLs, bot tokens and
 * provider keys, the set the ledger uses, since a packet moves between providers), home paths as ~, control characters and runs of space folded, em and en
 * dashes replaced, envelope tags neutralized the way untrusted() does it, Align's own headers defused, clipped to
 * `max` code points.
 */
function plain(s: unknown, max: number, home: string): string {
  if (s == null) return "";
  let t = homeless(redactSecrets(stripUnsafeText(String(s), false)), home);
  t = t.replace(CONTROL, " ").replace(/\s*\u2014\s*/g, " - ").replace(/\u2013/g, "-").replace(/\s+/g, " ").trim();
  t = defuseHeaders(neutralizeEnvelopeTags(t));
  return clip(t, max);
}

/**
 * A name shown outside the envelopes (lane, receipt target) or as a mission name: plain, with no markup characters and
 * no square brackets (look-alikes included, unbracket), so a folder, project or branch name can never read like one of
 * Align's bracketed headers.
 */
function ident(s: unknown, max: number, home: string): string {
  return clip(unbracket(plain(s, 4096, home).replace(/&lt;/g, "_").replace(/[<>`]/g, "_")), max);
}

/** A path shown outside the envelopes: like ident, clipped from the start. */
function identPath(s: unknown, max: number, home: string): string {
  return clipStart(plain(s, 4096, home).replace(/&lt;/g, "_").replace(/[<>`]/g, "_"), max);
}

/** A machine token (harness id, model name, mode): letters, digits and . _ : / - only. */
function token(s: unknown, max = 40): string {
  return String(s ?? "").replace(/[^A-Za-z0-9._:/-]+/g, "").slice(0, max);
}

const ISO_MINUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const hm = (isoTime: string | null | undefined): string => (isoTime && ISO_MINUTE.test(isoTime) ? isoTime.slice(11, 16) : "??:??");
/**
 * The build time with its date ("2026-12-09 22:40"): a stored packet is offered for up to a day after it was built, so
 * the header must say which day it describes.
 */
const stamp = (isoTime: string | null | undefined): string => (isoTime && ISO_MINUTE.test(isoTime) ? `${isoTime.slice(0, 10)} ${isoTime.slice(11, 16)}` : "an unknown time");
const words = (s: string): string => s.replace(/_/g, " ");
const plural = (n: number, w: string, many = `${w}s`): string => `${n} ${n === 1 ? w : many}`;

// ---- reading ---------------------------------------------------------------------------------------------------------

/** A v14 table read that a missing table or column never breaks: zero rows is normal until PR 3 to PR 5 fill them. */
function tolerant<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** The repository a branch mission lives in, as the packet reads it (missionRepo). */
interface MissionRepo {
  /** The repository's git common dir (realpath), or null when no root of the mission can be read. */
  common: string | null;
  /**
   * Worktree roots of the mission's repository: the mission's first root, the roots of its sessions, and the root of
   * any session active in the last 24 h whose common dir is the same. Empty for a mission with no repository.
   */
  roots: string[];
  /** The root shown in the packet: the newest mission session's root that still exists, else the mission's first. */
  shown: string | null;
}

/** Roots read per build: sessions of the mission, and recent sessions checked for the same common dir. */
const OWN_ROOTS_MAX = 20, RECENT_ROOTS_MAX = 200, ROOTS_MAX = 50;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where a mission's repository is now. missions.repo_root is the first folder that worked on the branch and is never
 * updated, so a later worktree of the same branch, or the first folder after it moved to another branch or was
 * removed, is found here: by the sessions of the mission and by the git common dir they share (files only, cached).
 */
/** True when the folder has its own .git (a directory, or a readable pointer file of a linked worktree). */
function hasOwnGit(root: string): boolean {
  try {
    return gitDirFor(root) !== null;
  } catch {
    return false; // an unreadable .git pointer file
  }
}

function commonDirOrNull(root: string, now: number): string | null {
  try {
    return gitCommonDirFor(root, now);
  } catch {
    return null;
  }
}

function missionRepo(db: Db, m: MissionRow, now: number): MissionRepo {
  if (!m.repo_root) return { common: null, roots: [], shown: null };
  const own = (stmt(db,
    "SELECT repo_root FROM sessions WHERE mission_id = ? AND repo_root IS NOT NULL ORDER BY last_active_at DESC, session_id LIMIT " + OWN_ROOTS_MAX,
  ).all(m.mission_id) as { repo_root: string }[]).map((r) => r.repo_root);
  const ownRoots = [...new Set([...own, m.repo_root])];
  let common: string | null = null;
  for (const r of ownRoots) {
    // gitCommonDirFor walks up parent folders, so a removed root finds any repository that encloses it. Its answer
    // counts only when the root still has its own .git, or when it is this mission's own repository (the mission id is
    // made from the common dir and branch, missions.ts repoMissionKey): never an enclosing repository's branch.
    const c = commonDirOrNull(r, now);
    if (c && (hasOwnGit(r) || repoMissionKey(c, r, m.git_branch).mission_id === m.mission_id)) {
      common = c;
      break;
    }
  }
  const roots = new Set(ownRoots);
  if (common) {
    const recent = stmt(db,
      "SELECT DISTINCT repo_root FROM sessions WHERE repo_root IS NOT NULL AND last_active_at >= ? LIMIT " + RECENT_ROOTS_MAX,
    ).all(now - HANDOFF_WINDOW_MS) as { repo_root: string }[];
    // Other sessions' folders join only while they are still checkouts of this repository themselves (missions.ts
    // missionKeyFor): a removed folder inside the repository is not one of its worktrees.
    for (const r of recent) if (!roots.has(r.repo_root) && hasOwnGit(r.repo_root) && commonDirOrNull(r.repo_root, now) === common) roots.add(r.repo_root);
  }
  return { common, roots: [...roots].slice(0, ROOTS_MAX), shown: ownRoots.find(isDir) ?? m.repo_root };
}

/**
 * Events and spans of the mission. Its sessions' own work: the workstreams of its sessions, and only its sessions (two
 * repositories with the same folder name and branch share a workstream id). For a mission on a repository, also the
 * work done on its branch in any worktree of that repository (each event and span keeps the repository root and branch
 * it happened on), so a session that later moved to another branch leaves its earlier work with this mission, and
 * that work never counts for the branch it moved to.
 */
function missionWhere(db: Db, m: MissionRow, repo: MissionRepo): Where {
  const own = "session_id IN (SELECT session_id FROM sessions WHERE mission_id = ?)";
  const sessionsWs = (stmt(db, "SELECT DISTINCT workstream_id FROM sessions WHERE mission_id = ? AND workstream_id IS NOT NULL LIMIT 100").all(m.mission_id) as { workstream_id: string }[])
    .map((r) => r.workstream_id);
  if (!m.repo_root || !repo.roots.length) {
    return { sql: `workstream_id IN (SELECT DISTINCT workstream_id FROM sessions WHERE mission_id = ?) AND ${own}`, args: [m.mission_id, m.mission_id] };
  }
  const ws = [...new Set([...sessionsWs, ...repo.roots.map((r) => knownWorkstreamId(db, r, m.git_branch))])];
  const marks = (n: number): string => Array.from({ length: n }, () => "?").join(",");
  return {
    sql: `workstream_id IN (${marks(ws.length)}) AND (${own} OR (git_branch IS ? AND repo_root IN (${marks(repo.roots.length)})))`,
    args: [...ws, m.mission_id, m.git_branch, ...repo.roots],
    mission_id: m.mission_id,
  };
}

/**
 * The commit the mission's branch points at: the branch ref in the repository's common dir, whichever branch any
 * checkout has out. A detached mission reads its shown checkout's HEAD while that checkout is still detached.
 */
function missionHead(m: MissionRow, repo: MissionRepo, now: number): string | null {
  if (!m.repo_root) return null;
  if (m.git_branch) return repo.common ? branchSha(repo.common, m.git_branch) : null;
  return repo.shown && resolveRepo(repo.shown, now).git_branch === null ? headSha(repo.shown) : null;
}

const MISSION_SESSIONS = "SELECT session_id FROM sessions WHERE mission_id = ?";

/** Stricter first: the order the packet names the modes that apply to a mission in. */
const MODE_RANK: readonly ModeName[] = ["design_only", "draft_only", "gated"];

/**
 * The mission's constraints as engine/modes.ts missionConstraints reads them (verify on read: a Mission Pass or an
 * unrestricted row whose proof does not verify is not shown, and a lock turned off without one still is): the modes
 * of the mission and its repository (`scope_mode`, every mode that applies joined with "_and_", strictest first;
 * `unrestricted` only when nothing else applies), the live pass, whether a call is on, and the live boundary kinds
 * that can apply to it (never their terms). Session and workstream modes are left out: they hold for one session or
 * folder, not for a session that picks the mission up.
 */
function constraintsFor(db: Db, m: { mission_id: string; repo_root: string | null }, repoKey: string, now: number, home: string, verifier: ProofVerifier): HandoffPacketV1["constraints"] {
  const c = tolerant(
    () => missionConstraints(db, verifier, { session_id: null, mission_id: m.mission_id, workstream_id: null, repo_root: m.repo_root, repo_key: repoKey || null }, now),
    null,
  );
  let scope: string | null = null;
  if (c?.modes.length) {
    const held = new Set(c.modes.map((x) => x.mode));
    const strict = MODE_RANK.filter((x) => held.has(x));
    scope = token((strict.length ? strict : held.has("unrestricted") ? ["unrestricted"] : []).join("_and_")) || null;
  }
  const onCall = c ? c.on_a_call : null;
  const boundaries = (c?.boundaries ?? []).slice(0, 12).map((k) => token(k)).filter(Boolean);
  const passUntil = c?.pass_until ?? null;
  const lanes = tolerant(() =>
    (stmt(db, "SELECT lane_id, leased_globs_json, port_start, port_end FROM lanes WHERE mission_id = ? AND status IN ('active','verified') ORDER BY created_at DESC LIMIT 3").all(m.mission_id) as
      { lane_id: string; leased_globs_json: string | null; port_start: number | null; port_end: number | null }[])
      .map((r) => {
        let globs: unknown = [];
        try {
          globs = JSON.parse(r.leased_globs_json ?? "[]");
        } catch {
          globs = [];
        }
        const leases = (Array.isArray(globs) ? globs : []).filter((g): g is string => typeof g === "string" && !!g).slice(0, 4).map((g) => ident(g, 60, home));
        const port = r.port_start != null && r.port_end != null ? `${Number(r.port_start)}-${Number(r.port_end)}` : null;
        return { name: ident(String(r.lane_id).replace(/^ln_/, ""), 50, home), leases, port };
      }), [] as HandoffPacketV1["constraints"]["lanes"]);
  const check = checkSourceFor(db, m.mission_id, verifier, home);
  return {
    scope_mode: scope, mission_pass_until: passUntil != null && passUntil > now ? iso(passUntil) : null, on_a_call: onCall, boundaries, lanes,
    ...(check ? { check } : {}),
  };
}

/**
 * The mission's check command (clipped, ~ paths) and who chose it, after the person's proof is checked
 * (verify-gate.ts effectiveVerifySource: a person's command whose proof does not verify reads as chosen by an agent).
 * Null when the mission has none, or on a ledger from before PR 4 (no verify_cmd_set_by column).
 */
export function checkSourceFor(db: Db, mission_id: string, verifier: ProofVerifier, home: string = packetHome()): { command: string; source: CheckSource } | null {
  return tolerant(() => {
    const row = stmt(db, "SELECT mission_id, verify_cmd, verify_cmd_set_by, verify_cmd_proof_id FROM missions WHERE mission_id = ?").get(mission_id) as
      | { mission_id: string; verify_cmd: string | null; verify_cmd_set_by: string | null; verify_cmd_proof_id: string | null }
      | undefined;
    if (!row) return null;
    const label = verifySourceLabel(effectiveVerifySource(db, row, verifier));
    const command = plain(row.verify_cmd ?? "", 80, home);
    if (!label || !command) return null;
    return { command, source: label === "chosen by you" ? "chosen by the person" : label };
  }, null);
}

interface MilestoneLike {
  sha?: unknown;
  subject?: unknown;
  at?: unknown;
}

function commitsFor(db: Db, w: Where, win: ResolvedWindow, home: string): HandoffPacketV1["source_verified"]["commits"] {
  const rows = stmt(db,
    `SELECT git_milestones_json FROM exec_spans WHERE ${w.sql} AND git_milestones_json IS NOT NULL AND ended_at >= ? ORDER BY ended_at DESC LIMIT 20`,
  ).all(...w.args, win.from) as { git_milestones_json: string }[];
  const seen = new Map<string, { sha: string; subject: string; at: number }>();
  for (const r of rows) {
    let list: unknown;
    try {
      list = JSON.parse(r.git_milestones_json);
    } catch {
      continue;
    }
    for (const m of Array.isArray(list) ? (list as MilestoneLike[]) : []) {
      const sha = typeof m?.sha === "string" ? m.sha.toLowerCase() : "";
      const at = Number(m?.at);
      if (!/^[0-9a-f]{7,64}$/.test(sha) || !Number.isFinite(at) || at < win.from || at >= win.to) continue;
      const key = sha.slice(0, 7);
      const prev = seen.get(key);
      if (!prev || prev.at < at) seen.set(key, { sha: key, subject: typeof m.subject === "string" ? m.subject : "", at });
    }
  }
  return [...seen.values()].sort((a, b) => b.at - a.at).slice(0, 3).map((c) => ({ sha: c.sha, subject: plain(c.subject, 120, home), at: iso(c.at)! }));
}

function lastCheckFor(db: Db, w: Where, win: ResolvedWindow, now: number, home: string) {
  const v = verificationFor(db, w, win, now);
  const lc = v.last_check;
  const why = v.open_check?.why;
  const when = (at: number): string => `at ${iso(at)!.slice(11, 16)} UTC`;
  const other = v.checkouts?.other_check;
  const more = {
    failures: v.failures,
    ...(v.open_check ? { no_result: (v.open_check.command ? plain(v.open_check.command, 80, home) : "") || "a check" } : {}),
    ...(why && why !== "no_result" ? { no_result_why: why } : {}),
    ...(v.checkouts ? { checkouts: { states: checkoutsText(v.checkouts), last_check_from: ident(checkoutName(v.checkouts), 60, home) || null, ...(other ? { other_check: plain(otherCheckText(other, when), 160, home) } : {}) } } : {}),
    ...(v.beside.length ? { does_not_count: plain(besideText(v, when), 240, home) } : {}),
    ...(v.over ? { checkout_over: true as const } : {}),
  };
  if (!lc) return { state: v.state, last_check: null, ...more };
  // The check's own output first (PR 4 task 10): ingest stores the scrubbed tail of every check run on its event
  // (exec_events.verify_tail); the last two lines are enough here. A run recorded before PR 4 has none, and its span's
  // outcome_tail (the newest output of the span the check ran in) is read instead.
  let tail: string | null = tolerant(() => (lc.event_id === undefined ? null : checkTail(db, lc.event_id)), null);
  if (!tail) tail = latestOutcome(db, w, win, lc).tail;
  return {
    state: v.state,
    last_check: {
      command: lc.command ? plain(lc.command, 80, home) || null : null,
      exit_code: Number.isInteger(lc.exit_code) ? lc.exit_code : null,
      status: lc.status,
      at: iso(lc.at)!,
      tail: tail ? plain(tail, 200, home) || null : null,
    },
    ...more,
  };
}

function filesFor(db: Db, w: Where, win: ResolvedWindow, home: string): HandoffPacketV1["source_verified"]["files"] {
  const rows = stmt(db,
    `SELECT target, GROUP_CONCAT(DISTINCT harness) AS hs, MAX(ts) AS last FROM exec_events
     WHERE ${w.sql} AND kind = 'file_edit' AND ts >= ? AND ts < ? AND status IN ('ok','unconfirmed') AND target IS NOT NULL
     GROUP BY target ORDER BY last DESC, target LIMIT 8`,
  ).all(...w.args, win.from, win.to) as { target: string; hs: string | null; last: number }[];
  return rows.map((r) => ({
    path: identPath(r.target, 160, home),
    by: [...new Set(String(r.hs ?? "").split(",").map((h) => token(h)).filter(Boolean))].sort(),
  }));
}

/**
 * The mission's three ledger rows of the window with the newest outcome (engine/actions.ts listActionsByResult, PR 4
 * task 10; R1-26): a send held before the window and sent inside it is listed, at the time it was sent, as align sent
 * shows it. The read has no end time, so rows whose outcome is after the window are read and dropped here (up to
 * LIST_ACTIONS_MAX of them).
 */
function receiptsFor(db: Db, mission_id: string, win: ResolvedWindow, home: string): HandoffPacketV1["source_verified"]["receipts"] {
  return tolerant(() =>
    listActionsByResult(db, { mission_id, since: win.from, limit: LIST_ACTIONS_MAX }).rows
      .filter((r) => resultAt(r) < win.to)
      .slice(0, 3)
      .map((r) => ({ channel: token(r.channel), to: ident(r.recipient_or_target, 60, home), status: token(r.status), at: iso(resultAt(r))! })), []);
}

/** The open-dispatch line for a model mismatch. MISMATCH_LINE matches exactly these lines. */
const mismatchLine = (harness: string, asked: string, ran: string): string => `${harness} was asked for ${asked} but ran ${ran}`;
/** "a" or "an" before a harness label ("an Antigravity session", "an OpenCode session", "a Codex session"). */
const article = (word: string): string => (/^[aeiou]/i.test(word) ? "an" : "a");
const MISMATCH_LINE = / was asked for .+ but ran \S/;

function unresolvedFor(db: Db, mission_id: string, w: Where, win: ResolvedWindow, home: string, failures: readonly Failure[]): HandoffPacketV1["unresolved"] {
  // A loop, or a file edited again and again, that a passing check came after is over. A formatter's pass ends neither.
  const lastPass = (stmt(db, `SELECT ts, target FROM exec_events WHERE ${w.sql} AND is_verify = 1 AND status = 'ok' AND ts >= ? AND ts < ? ORDER BY +ts DESC LIMIT 50`)
    .all(...w.args, win.from, win.to) as { ts: number; target: string | null }[]).find((r) => !looksOnly(r.target))?.ts ?? 0;
  // Failing work: a span with a failed check that no later pass answered (status.ts verificationFor), or a waste span.
  // Not any failed command: a grep or rg that found nothing, `test -f` on a missing file and `git diff --quiet` with
  // changes all exit non-zero, and they count in commands_failed and set span status 'failing' (compactor.ts persist)
  // without anything having failed.
  const spans = [...new Set(failures.slice(0, 20).flatMap((f) => (stmt(db,
    `SELECT DISTINCT span_id FROM exec_events WHERE ${w.sql} AND is_verify = 1 AND status = 'error' AND target IS ? AND ts > ? AND ts <= ? AND span_id IS NOT NULL ORDER BY +ts DESC LIMIT 3`,
  ).all(...w.args, f.text, Math.max(f.since, win.from - 1), f.at) as { span_id: string }[]).map((r) => r.span_id)))];
  const failing = (stmt(db,
    `SELECT summary FROM exec_spans WHERE ${w.sql} AND ended_at >= ? AND started_at < ? AND ((is_waste = 1 AND ended_at > ?) OR span_id IN (${spans.map(() => "?").join(",")}))
     ORDER BY ended_at DESC LIMIT 3`,
  ).all(...w.args, win.from, win.to, lastPass, ...spans) as { summary: string }[]).map((r) => plain(r.summary || "a failing work span", 160, home));

  const pairs = stmt(db,
    `SELECT target, session_a, session_b, edits, last_ts FROM collisions WHERE last_ts >= ? AND first_ts < ?
       AND (session_a IN (${MISSION_SESSIONS}) OR session_b IN (${MISSION_SESSIONS})) ORDER BY last_ts DESC LIMIT 50`,
  ).all(win.from, win.to, mission_id, mission_id) as { target: string; session_a: string; session_b: string; edits: number; last_ts: number }[];
  const byFile = new Map<string, { sessions: Set<string>; edits: number; last: number }>();
  for (const p of pairs) {
    const cur = byFile.get(p.target) ?? { sessions: new Set<string>(), edits: 0, last: 0 };
    cur.sessions.add(p.session_a).add(p.session_b);
    cur.edits += Number(p.edits) || 0;
    cur.last = Math.max(cur.last, p.last_ts);
    byFile.set(p.target, cur);
  }
  const collisions = [...byFile.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, 3)
    .map(([file, c]) => `${identPath(file, 120, home)} (${plural(c.edits, "edit")} by ${plural(c.sessions.size, "session")})`);

  const thrashing = (stmt(db,
    `SELECT thrashed_file AS f, MAX(max_file_edits) AS n, MAX(ended_at) AS last FROM exec_spans
     WHERE ${w.sql} AND ended_at >= ? AND ended_at > ? AND thrashed_file IS NOT NULL AND (max_file_edits >= 4 OR poll_count >= 5)
     GROUP BY thrashed_file ORDER BY last DESC LIMIT 3`,
  ).all(...w.args, win.from, lastPass) as { f: string; n: number; last: number }[])
    .map((r) => `${identPath(r.f, 120, home)} (${plural(Number(r.n) || 0, "edit")} without a passing check)`);

  const escalations = (stmt(db,
    `SELECT question_text FROM escalations WHERE status = 'open' AND kind <> 'owner_question' AND created_at >= ? AND session_id IN (${MISSION_SESSIONS}) ORDER BY created_at DESC LIMIT 3`,
  ).all(win.from, mission_id) as { question_text: string }[]).map((r) => plain(r.question_text, 160, home)).filter(Boolean);

  const owner_questions = Number((stmt(db,
    `SELECT COUNT(*) AS n FROM escalations WHERE status = 'open' AND kind = 'owner_question' AND created_at >= ? AND (expires_at IS NULL OR expires_at > ?) AND session_id IN (${MISSION_SESSIONS})`,
  ).get(win.from, win.to - 1, mission_id) as { n: number }).n);

  const dispatches = tolerant(() =>
    (stmt(db,
      // A queued task is open only while its message still waits: one delivered, cancelled, expired or gone is not.
      // Model mismatches come first: the packet is the one place the next agent hears that a worker ran another model,
      // so newer held or queued tasks must never push one out.
      `SELECT d.harness, d.state, d.requested_tier, d.requested_model, d.observed_model, d.mismatch
       FROM dispatches d LEFT JOIN mailbox_messages m ON m.message_id = d.message_id
       WHERE d.mission_id = ? AND d.created_at >= ? AND (
         d.state IN ('spawning','spawn_deferred') OR d.mismatch = 1
         OR (d.state = 'queued' AND m.status = 'pending' AND (m.expires_at IS NULL OR m.expires_at > ?)))
       ORDER BY d.mismatch DESC, d.created_at DESC LIMIT 2`,
    ).all(mission_id, win.from, win.to - 1) as { harness: string; state: string; requested_tier: string | null; requested_model: string | null; observed_model: string | null; mismatch: number }[])
      .map((r) => {
        // The harness as people name it (mailbox.ts harnessLabel: a fixed label, or an unknown id's letters and digits).
        const h = harnessLabel(r.harness);
        if (Number(r.mismatch) === 1) {
          const asked = token(r.requested_model) || (r.requested_tier ? `${token(r.requested_tier)} tier` : "a model");
          return mismatchLine(h, asked, token(r.observed_model) || "another model");
        }
        if (r.state === "spawn_deferred") return `a task for ${h} waits until ${article(h)} ${h} session starts on this mission`;
        return `a task for ${h} is ${r.state === "spawning" ? "starting" : "queued"}`;
      }), [] as string[]);

  return { failing, collisions, thrashing, escalations, ...(owner_questions ? { owner_questions } : {}), dispatches };
}

function agentReportedFor(db: Db, mission_id: string, win: ResolvedWindow, home: string): HandoffPacketV1["agent_reported"] {
  const goal = stmt(db, "SELECT session_goal FROM sessions WHERE mission_id = ? AND session_goal IS NOT NULL ORDER BY last_active_at DESC LIMIT 1").get(mission_id) as
    | { session_goal: string }
    | undefined;
  const rows = stmt(db,
    `SELECT harness, recent_assistant_json FROM sessions WHERE mission_id = ? AND last_active_at >= ? AND recent_assistant_json IS NOT NULL
     ORDER BY last_active_at DESC LIMIT 20`,
  ).all(mission_id, win.from) as { harness: string; recent_assistant_json: string }[];
  const all: { harness: string; ts: number; text: string }[] = [];
  for (const r of rows) {
    let list: unknown;
    try {
      list = JSON.parse(r.recent_assistant_json);
    } catch {
      continue;
    }
    for (const e of Array.isArray(list) ? (list as { ts?: unknown; text?: unknown }[]) : []) {
      const ts = Number(e?.ts);
      if (typeof e?.text !== "string" || !Number.isFinite(ts) || ts < win.from || ts >= win.to) continue;
      all.push({ harness: r.harness, ts, text: e.text });
    }
  }
  const seen = new Set<string>();
  const summaries: HandoffPacketV1["agent_reported"]["summaries"] = [];
  for (const s of all.sort((a, b) => b.ts - a.ts)) {
    const text = plain(s.text, 200, home);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    summaries.push({ harness: token(s.harness) || "agent", at: iso(s.ts)!, text });
    if (summaries.length === 3) break;
  }
  const objective = goal ? plain(goal.session_goal, 300, home) || null : null;
  return { objective, summaries };
}

/**
 * The packet as read, before fitting. Null for an unknown mission. Read-only; no child process. `verifier` checks the
 * person's proofs behind a Mission Pass and an unrestricted mode (default: the approval key of the supervision home
 * this ledger is in; align-d passes its pinned verifier).
 */
export function collectPacket(
  db: Db,
  mission_id: string,
  now: number,
  home: string = packetHome(),
  verifier: ProofVerifier = dbProofVerifier(db),
): { packet: HandoffPacketV1; meta: Omit<BuiltPacket, "packet" | "json" | "md" | "sha256" | "bytes"> } | null {
  if (!MISSION_ID.test(mission_id)) return null;
  const m = getMission(db, mission_id);
  if (!m) return null;
  const newest = stmt(db, "SELECT workstream_id, last_active_at FROM sessions WHERE mission_id = ? ORDER BY last_active_at DESC LIMIT 1").get(mission_id) as
    | { workstream_id: string; last_active_at: number }
    | undefined;
  // `to` is exclusive in the shared readers, so an event at the build instant counts.
  const win: ResolvedWindow = { label: "24h", from: now - HANDOFF_WINDOW_MS, to: now + 1 };
  const repo = missionRepo(db, m, now);
  const w = missionWhere(db, m, repo);
  const head = missionHead(m, repo, now);
  const check = lastCheckFor(db, w, win, now, home);
  const partial = tolerant(() => partialRecordFor(db, { sql: "mission_id = ?", args: [mission_id] }, win), null);
  const packet: HandoffPacketV1 = {
    v: 1,
    mission: {
      id: m.mission_id,
      title: ident(m.title, 80, home) || "mission",
      repo: repo.shown ? identPath(repo.shown, 120, home) : null,
      branch: m.git_branch ? ident(m.git_branch, 80, home) : null,
      status: token(m.status) || "active",
    },
    as_of: iso(now)!,
    constraints: constraintsFor(db, m, repo.common ?? "", now, home, verifier),
    source_verified: {
      head: head ? head.slice(0, 7) : null,
      commits: commitsFor(db, w, win, home),
      last_check: check.last_check,
      verification_state: check.state,
      ...(check.no_result ? { no_result: check.no_result } : {}),
      ...(check.no_result_why ? { no_result_why: check.no_result_why } : {}),
      ...(check.does_not_count ? { does_not_count: check.does_not_count } : {}),
      ...(check.checkouts ? { checkouts: check.checkouts } : {}),
      ...(check.checkout_over ? { checkout_over: true as const } : {}),
      ...(partial ? { not_recorded: partialText(partial) } : {}),
      files: filesFor(db, w, win, home),
      receipts: receiptsFor(db, mission_id, win, home),
    },
    unresolved: unresolvedFor(db, mission_id, w, win, home, check.failures),
    agent_reported: agentReportedFor(db, mission_id, win, home),
  };
  return { packet, meta: { workstream_id: newest?.workstream_id ?? null, repo_root: repo.shown, git_branch: m.git_branch, last_active_at: newest?.last_active_at ?? null } };
}

// ---- serializing -------------------------------------------------------------------------------------------------------

/**
 * The stored JSON: the packet, then scrubText over the whole string as a second pass. Every string was scrubbed when
 * it was read, so a second-pass match that would cut across the JSON structure is not applied.
 */
export function packetJson(p: HandoffPacketV1): string {
  const raw = JSON.stringify(p);
  // redactSecrets reads at most SCRUB_PREFIX_CHARS; a longer packet gets the scrub.ts pass (its strings were redacted
  // when they were read, plain()).
  const second = raw.length <= SCRUB_PREFIX_CHARS ? redactSecrets(raw) : scrubText(raw);
  if (second === raw) return raw;
  try {
    JSON.parse(second);
    return second;
  } catch {
    return raw;
  }
}

/** sha256 of the packet's content (as_of left out), hex. */
export function packetSha(p: HandoffPacketV1): string {
  return crypto.createHash("sha256").update(packetJson({ ...p, as_of: "" })).digest("hex");
}

function timeOf(isoTime: string, asOf: string): string {
  return isoTime.slice(0, 10) === asOf.slice(0, 10) ? hm(isoTime) : `${isoTime.slice(5, 10)} ${hm(isoTime)}`;
}

const NO_RESULT_LINES: Record<string, string> = {
  no_tests: "The newest test run since the last edit ran no tests",
  failures_in_output: "A check since the last edit exited 0 while its output reports failures",
};

/**
 * The Markdown a new session reads: header line (mission id and build date and time only), constraints, what Align
 * checked, what is still open, then the free text in two untrusted() envelopes (repo_and_logs starts with the mission's
 * title, folder and branch), then the directive. Times are UTC. A second scrubText pass runs over the body.
 */
export function renderMarkdown(p: HandoffPacketV1, home: string = packetHome()): string {
  const s = p.source_verified;
  const u = p.unresolved;
  const a = p.agent_reported;
  const c = p.constraints;
  const asOf = typeof p.as_of === "string" ? p.as_of : "";
  const title = ident(p.mission?.title, 80, home) || "mission";
  const repo = p.mission?.repo ? identPath(p.mission.repo, 120, home) : "";
  const branch = p.mission?.branch ? ident(p.mission.branch, 80, home) : "";
  const lines: string[] = [];
  // Only Align's own tokens on Align's header line: the mission's title, folder and branch are names an agent can
  // choose (a project label, a folder made with mkdir, a branch from git checkout -b), so they are listed inside the
  // repo_and_logs envelope below, never in Align's voice.
  lines.push(`${HANDOFF_HEADER} Mission ${token(p.mission?.id) || "unknown"}, as of ${stamp(asOf)} UTC; its name, folder and branch are in the repo_and_logs block.`);

  // Lane names and leased file patterns are chosen by agents (align lane create --leases), so only their count is in
  // Align's own line; the names and patterns are listed inside the repo_and_logs block.
  const lanes = (c.lanes ?? []).map((l) => {
    const leases = (l.leases ?? []).map((g) => ident(g, 60, home)).filter(Boolean);
    return `${ident(l.name, 50, home)}${leases.length ? ` (${leases.join(", ")})` : ""}${l.port ? `, ports ${token(l.port)}` : ""}`;
  });
  // A check command is shown only with a source Align names (a hand-built packet may carry anything else).
  const checkCmd = c.check && CHECK_SOURCES.has(String(c.check.source)) ? plain(c.check.command, 80, home) : "";
  lines.push(
    `Constraints: ${c.scope_mode ? `scope mode ${words(token(c.scope_mode))}` : "no scope mode"}; `
      + `${c.mission_pass_until ? `Mission Pass until ${timeOf(c.mission_pass_until, asOf)} UTC` : "no Mission Pass"}; `
      + `${c.on_a_call == null ? "call state unknown" : c.on_a_call ? "on a call" : "not on a call"}; `
      + `${c.boundaries?.length ? `boundaries: ${c.boundaries.map((b) => words(token(b))).join(", ")}` : "no boundaries"}; `
      + `${lanes.length ? `${plural(lanes.length, "lane")}, named in the repo_and_logs block` : "no lanes"}`
      // Who chose the check command is Align's own label (one of CHECK_SOURCES); the command is in the repo_and_logs block.
      + `${checkCmd ? `; check command ${c.check!.source}, in the repo_and_logs block` : ""}.`,
  );

  lines.push("Checked by Align from the repo and logs:");
  const commits = s.commits ?? [];
  // Counts are left out on purpose: after trimming they would undercount.
  lines.push(`- HEAD ${s.head ? token(s.head, 12) : "unknown"}; ${commits.length ? "newest commits in the repo_and_logs block" : "no commits seen in the last 24 h"}.`);
  const lc = s.last_check;
  lines.push(lc
    ? `- Last check ${lc.status === "ok" ? "passed" : "failed"}${lc.exit_code != null ? ` (exit ${Number(lc.exit_code)})` : ""} at ${timeOf(lc.at, asOf)}; state: ${words(token(s.verification_state))}.`
    : `- No ${s.does_not_count ? "test, build or type check" : "check"} ${s.no_result ? "result" : "run"} in the last 24 h${s.checkouts?.other_check ? " in the checkout this is about" : ""}; state: ${words(token(s.verification_state))}.`);
  if (s.checkout_over) lines.push("- That was in a checkout that landed or was removed since, so nothing is left to check there.");
  if (s.checkouts) lines.push(`- ${s.checkouts.states ? `It has several checkouts: ${ident(s.checkouts.states, 120, home)}. The line above is about the one` : "The line above is about a checkout its sessions do not sit in,"} named in the repo_and_logs block.`);
  if (s.no_result) lines.push(`- ${NO_RESULT_LINES[String(s.no_result_why)] ?? "A check run since the last edit has no result Align can see"}; its command is in the repo_and_logs block.`);
  if (s.does_not_count) lines.push("- Other checks ran and do not change that; they are in the repo_and_logs block.");
  if (s.not_recorded) lines.push(`- ${ident(s.not_recorded, 400, home)}.`);
  // File names are chosen by agents, so they are listed only inside the repo_and_logs block, never in this part.
  const files = s.files ?? [];
  lines.push(files.length ? "- Edited files: newest first in the repo_and_logs block." : "- No file edits in the last 24 h.");
  // Recipients and push targets come from agent commands, so Align's line names only the channel, the state and the
  // time; who or where each went is inside the repo_and_logs block.
  const receipts = s.receipts ?? [];
  if (receipts.length) {
    lines.push(`- Sends and pushes: ${receipts.map((r) => `${words(token(r.channel))} ${words(token(r.status))} at ${timeOf(r.at, asOf)}`).join("; ")}; targets in the repo_and_logs block.`);
  }

  const open: string[] = [];
  if (u.failing?.length) open.push("- Failing work: details in the repo_and_logs block.");
  if (u.collisions?.length) open.push("- Files edited by more than one session: in the repo_and_logs block.");
  if (u.thrashing?.length) open.push("- Files edited again and again: in the repo_and_logs block.");
  if (u.escalations?.length) open.push("- Open questions for the person: text in the agent_reported block.");
  if (u.owner_questions) open.push(`- ${plural(u.owner_questions, "question")} waiting on the goal's owner, who answers in the workspace. Work goes on meanwhile.`);
  if (u.dispatches?.length) open.push(`- Dispatches: ${u.dispatches.map((x) => ident(x, 120, home)).join("; ")}.`);
  if (open.length) lines.push("Still open:", ...open);
  else lines.push("Still open: nothing Align can see.");

  const logs: string[] = [`Mission: ${title}${repo ? ` in ${repo}` : ""}${branch && !title.includes(branch) ? `, branch ${branch}` : ""}`];
  if (lanes.length) logs.push(`Lanes: ${lanes.join("; ")}`);
  if (checkCmd) logs.push(`Check command: ${checkCmd}`);
  if (receipts.length) logs.push(`Sends and pushes to: ${receipts.map((r) => `${words(token(r.channel))} to ${ident(r.to, 60, home)}`).join("; ")}`);
  if (commits.length) logs.push(`Commits: ${commits.map((x) => `${token(x.sha, 12)} ${x.subject}`).join("; ")}`);
  if (files.length) logs.push(`Edited files, newest first: ${files.map((f) => `${identPath(f.path, 160, home)}${f.by?.length ? ` (${f.by.map((h) => token(h)).join(", ")})` : ""}`).join("; ")}`);
  if (lc && (lc.command || lc.tail)) logs.push(`Last check: ${lc.command ?? "a check"}${lc.tail ? `; output: ${lc.tail}` : ""}`);
  if (s.checkouts?.last_check_from) logs.push(`Last check and state are about the checkout: ${ident(s.checkouts.last_check_from, 60, home)}`);
  if (s.no_result) logs.push(`No result for: ${plain(s.no_result, 80, home)}`);
  if (s.checkouts?.other_check) logs.push(`Check in another checkout: ${plain(s.checkouts.other_check, 160, home)}`);
  if (s.does_not_count) logs.push(`Other checks: ${plain(s.does_not_count, 240, home)}`);
  if (u.failing?.length) logs.push(`Failing: ${u.failing.join("; ")}`);
  if (u.collisions?.length) logs.push(`Edited by more than one session: ${u.collisions.map((x) => ident(x, 160, home)).join("; ")}`);
  if (u.thrashing?.length) logs.push(`Edited again and again: ${u.thrashing.map((x) => ident(x, 160, home)).join("; ")}`);

  const agent: string[] = [];
  if (a.objective) agent.push(`Objective: ${a.objective}`);
  if (u.escalations?.length) agent.push(`Open questions: ${u.escalations.join(" | ")}`);
  for (const r of a.summaries ?? []) agent.push(`${token(r.harness)} at ${timeOf(r.at, asOf)}: ${r.text}`);
  if (!agent.length) agent.push("No objective or replies recorded.");

  // The second scrubText pass (pr2.md 6) runs line by line, and on each envelope's text before it is wrapped. Its key
  // and value patterns allow a newline between a key and its value, so over the joined body a line ending in "token:"
  // or "API_KEY=" (an agent reply, a check's output) would take the next line, an envelope's closing tag or the line
  // after it for the value: the envelope would be left open with Align's directive inside it.
  // Dashes are replaced per line too, so the space folding around an em dash never joins a line to a closing tag.
  const second = (xs: string[]): string =>
    xs.map((l) => redactSecrets(homeless(l, home)).replace(/[^\S\n]*\u2014[^\S\n]*/g, " - ").replace(/\u2013/g, "-")).join("\n");
  const body = [second(lines), untrusted("repo_and_logs", `\n${second(logs)}\n`), untrusted("agent_reported", `\n${second(agent)}\n`)].join("\n");
  return `${body}\n${HANDOFF_DIRECTIVE}`;
}

// ---- fitting ------------------------------------------------------------------------------------------------------------

const clone = (p: HandoffPacketV1): HandoffPacketV1 => JSON.parse(JSON.stringify(p)) as HandoffPacketV1;
const clipText = (n: number) => (t: string): string => clip(t, n);

/**
 * Trim steps, lowest-priority detail first (pr2.md 2.1): fewer replies, shorter replies, fewer files, one commit, one
 * item per open list, a shorter objective, no receipts, no lane leases. The steps after those only run for packets
 * full of long or multi-byte text, and keep at least one file, commit, failing span and question so a packet with
 * substance keeps it.
 */
const STEPS: readonly (readonly [string, (p: HandoffPacketV1) => void])[] = [
  ["replies to 2", (p) => void (p.agent_reported.summaries = p.agent_reported.summaries.slice(0, 2))],
  ["replies to 1", (p) => void (p.agent_reported.summaries = p.agent_reported.summaries.slice(0, 1))],
  ["reply text to 120", (p) => p.agent_reported.summaries.forEach((s) => (s.text = clip(s.text, 120)))],
  ["files to 5", (p) => void (p.source_verified.files = p.source_verified.files.slice(0, 5))],
  ["commits to 1", (p) => void (p.source_verified.commits = p.source_verified.commits.slice(0, 1))],
  ["failing to 1", (p) => void (p.unresolved.failing = p.unresolved.failing.slice(0, 1))],
  ["collisions to 1", (p) => void (p.unresolved.collisions = p.unresolved.collisions.slice(0, 1))],
  ["thrashing to 1", (p) => void (p.unresolved.thrashing = p.unresolved.thrashing.slice(0, 1))],
  ["questions to 1", (p) => void (p.unresolved.escalations = p.unresolved.escalations.slice(0, 1))],
  ["objective to 150", (p) => void (p.agent_reported.objective = p.agent_reported.objective == null ? null : clip(p.agent_reported.objective, 150))],
  ["no receipts", (p) => void (p.source_verified.receipts = [])],
  ["no lane leases", (p) => p.constraints.lanes.forEach((l) => (l.leases = []))],
  // Beyond the planned order: only long or multi-byte text gets here.
  ["reply text to 60", (p) => p.agent_reported.summaries.forEach((s) => (s.text = clip(s.text, 60)))],
  // A model mismatch is the line kept: unresolvedFor lists them first, and a hand-built packet may not.
  ["dispatches to 1", (p) => {
    const d = p.unresolved.dispatches;
    p.unresolved.dispatches = d.length ? [d.find((x) => MISMATCH_LINE.test(String(x))) ?? d[0]] : [];
  }],
  ["files to 3", (p) => void (p.source_verified.files = p.source_verified.files.slice(0, 3))],
  ["commit subjects and check tail", (p) => {
    p.source_verified.commits.forEach((c) => (c.subject = clip(c.subject, 60)));
    if (p.source_verified.last_check?.tail) p.source_verified.last_check.tail = clip(p.source_verified.last_check.tail, 80);
  }],
  ["objective to 80", (p) => void (p.agent_reported.objective = p.agent_reported.objective == null ? null : clip(p.agent_reported.objective, 80))],
  ["no replies", (p) => void (p.agent_reported.summaries = [])],
  ["open items to 80", (p) => {
    const u = p.unresolved;
    [u.failing, u.escalations, u.collisions, u.thrashing].forEach((list) => list.forEach((t, i) => (list[i] = clip(t, 80))));
  }],
  ["file paths to 80", (p) => p.source_verified.files.forEach((f) => (f.path = clipStart(f.path, 80)))],
  ["files to 1", (p) => void (p.source_verified.files = p.source_verified.files.slice(0, 1))],
  ["no collisions or thrashing", (p) => {
    p.unresolved.collisions = [];
    p.unresolved.thrashing = [];
  }],
  ["no dispatches", (p) => void (p.unresolved.dispatches = [])],
  ["no lanes, 3 boundaries", (p) => {
    p.constraints.lanes = [];
    p.constraints.boundaries = p.constraints.boundaries.slice(0, 3);
  }],
  ["no checkout counts", (p) => void delete p.source_verified.checkouts],
  ["no unfinished check", (p) => {
    delete p.source_verified.no_result;
    delete p.source_verified.no_result_why;
    delete p.source_verified.does_not_count;
  }],
  ["no check tail", (p) => {
    const lc = p.source_verified.last_check;
    if (lc) {
      lc.tail = null;
      lc.command = lc.command == null ? null : clip(lc.command, 40);
    }
  }],
  ["check command to 40", (p) => {
    const c = p.constraints.check;
    if (c) c.command = clip(c.command, 40);
  }],
  ["no objective", (p) => void (p.agent_reported.objective = null)],
  ["open items to 40", (p) => {
    p.unresolved.failing = p.unresolved.failing.map(clipText(40));
    p.unresolved.escalations = p.unresolved.escalations.map(clipText(40));
    p.source_verified.commits.forEach((c) => (c.subject = clip(c.subject, 30)));
  }],
  ["mission fields", (p) => {
    p.mission.title = clip(p.mission.title, 40);
    p.mission.repo = p.mission.repo == null ? null : clipStart(p.mission.repo, 60);
    p.mission.branch = p.mission.branch == null ? null : clip(p.mission.branch, 40);
  }],
  ["everything to 20", (p) => {
    const short = clipText(20);
    p.source_verified.files.forEach((f) => (f.path = clipStart(f.path, 20)));
    p.source_verified.commits.forEach((c) => (c.subject = short(c.subject)));
    p.unresolved.failing = p.unresolved.failing.map(short);
    p.unresolved.escalations = p.unresolved.escalations.map(short);
    p.mission.title = short(p.mission.title);
    p.mission.repo = p.mission.repo == null ? null : clipStart(p.mission.repo, 20);
    p.mission.branch = p.mission.branch == null ? null : short(p.mission.branch);
  }],
];

function fits(p: HandoffPacketV1, home: string): boolean {
  return Buffer.byteLength(packetJson(p)) <= PACKET_JSON_MAX_BYTES && renderMarkdown(p, home).length <= PACKET_MD_MAX_CHARS;
}

/** The trim steps by name, in the order fitPacket runs them (the first 12 are the planned order of pr2.md 2.1). */
export const TRIM_STEPS: readonly string[] = STEPS.map(([name]) => name);

/**
 * Trim in the fixed order until the JSON is at most 2,400 bytes and the Markdown at most 2,200 characters. `trace`,
 * when given, gets the name of each step that changed the packet, in order (a step with nothing to trim is left out).
 */
export function fitPacket(p: HandoffPacketV1, home: string = packetHome(), trace?: string[]): HandoffPacketV1 {
  const cur = clone(p);
  if (fits(cur, home)) return cur;
  for (const [name, step] of STEPS) {
    const before = trace ? packetJson(cur) : "";
    step(cur);
    if (trace && packetJson(cur) !== before) trace.push(name);
    if (fits(cur, home)) return cur;
  }
  return cur;
}

/** True when a new session has something to learn: edits, a check run, a commit, a failing span or an open question. */
export function hasSubstance(p: HandoffPacketV1 | null | undefined): boolean {
  const s = p?.source_verified;
  const u = p?.unresolved;
  const n = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  return !!s && (n(s.files) > 0 || s.last_check != null || n(s.commits) > 0 || n(u?.failing) > 0 || n(u?.escalations) > 0);
}

/**
 * Build the packet for a mission: read, fit, serialize. Read-only, no child process, one 24 h window ending at `now`.
 * Null for an unknown mission, or (never seen in practice) a packet the trim steps could not bring under the caps.
 */
export function buildHandoff(db: Db, mission_id: string, now: number, home: string = packetHome(), verifier: ProofVerifier = dbProofVerifier(db)): BuiltPacket | null {
  const got = collectPacket(db, mission_id, now, home, verifier);
  if (!got) return null;
  const packet = fitPacket(got.packet, home);
  const json = packetJson(packet);
  let md = renderMarkdown(packet, home);
  if (md.length > PACKET_MD_MAX_CHARS) {
    // Not reached with the trim steps above; kept so the stored row can never break the schema cap. The body is cut
    // and an envelope left open by the cut is closed, so free text never ends up outside one.
    const close = "</untrusted-text>";
    const body = md.slice(0, md.length - HANDOFF_DIRECTIVE.length - 1);
    let cut = clip(body, PACKET_MD_MAX_CHARS - HANDOFF_DIRECTIVE.length - 1 - close.length - 1);
    if (cut.lastIndexOf("<untrusted-text ") > cut.lastIndexOf(close)) cut += `\n${close}`;
    md = `${cut}\n${HANDOFF_DIRECTIVE}`;
  }
  const bytes = Buffer.byteLength(json);
  if (bytes > PACKET_JSON_MAX_BYTES) return null;
  return { packet, json, md, sha256: packetSha(packet), bytes, ...got.meta };
}

/** The packet with one more thing said about what its record lacks (align handoff while align-d is off). */
export function withNotRecorded(p: HandoffPacketV1, note: string, home: string = packetHome()): { packet: HandoffPacketV1; json: string; md: string } {
  const said = p.source_verified.not_recorded;
  const packet = fitPacket({ ...p, source_verified: { ...p.source_verified, not_recorded: said ? `${note}; ${said}` : note } }, home);
  return { packet, json: packetJson(packet), md: renderMarkdown(packet, home) };
}

// ---- storing -----------------------------------------------------------------------------------------------------------

const PACKET_COLS = "mission_id, workstream_id, packet_json, packet_md, packet_sha256, dirty, updated_at";

export function readPacket(db: Db, mission_id: string): StoredPacket | null {
  if (!MISSION_ID.test(mission_id)) return null;
  const r = stmt(db, `SELECT ${PACKET_COLS} FROM handoff_packets WHERE packet_key = ?`).get(packetKey(mission_id)) as StoredPacket | undefined;
  return r ? { ...r, mission_id: r.mission_id ?? mission_id } : null;
}

/**
 * Build and store the mission's packet (packet_key "ms:<id>", dirty 0). Returns the stored row, or null for an unknown
 * mission. updated_at is the build time, or the newest session activity when that is later (a clock that ran ahead),
 * so the refresh loop does not rebuild the same packet on every tick.
 */
export function materializeHandoff(db: Db, mission_id: string, now: number, home: string = packetHome(), verifier: ProofVerifier = dbProofVerifier(db)): StoredPacket | null {
  const b = buildHandoff(db, mission_id, now, home, verifier);
  if (!b) return null;
  storePacket(db, mission_id, b, now);
  return readPacket(db, mission_id);
}

/** The one upsert of handoff_packets. verified_at and verify_event_id (PR 4) are left as they are. */
function storePacket(db: Db, mission_id: string, b: BuiltPacket, now: number): void {
  stmt(db,
    `INSERT INTO handoff_packets (packet_key, mission_id, workstream_id, repo_root, git_branch, packet_version, packet_sha256, packet_json, packet_md, dirty, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 0, ?)
     ON CONFLICT(packet_key) DO UPDATE SET mission_id = excluded.mission_id, workstream_id = excluded.workstream_id, repo_root = excluded.repo_root,
       git_branch = excluded.git_branch, packet_version = excluded.packet_version, packet_sha256 = excluded.packet_sha256,
       packet_json = excluded.packet_json, packet_md = excluded.packet_md, dirty = 0, updated_at = excluded.updated_at`,
  ).run(packetKey(mission_id), mission_id, b.workstream_id, b.repo_root, b.git_branch, b.sha256, b.json, b.md, Math.max(now, b.last_active_at ?? 0));
}

/**
 * True when a stored packet no longer shows the mission: marked dirty, or a session of the mission was active after it
 * was built (the refresh loop has not caught up, or does not run because mission mode is off).
 */
export function packetOutOfDate(db: Db, p: StoredPacket): boolean {
  if (Number(p.dirty) === 1) return true;
  const r = stmt(db, "SELECT MAX(last_active_at) AS last FROM sessions WHERE mission_id = ?").get(p.mission_id) as { last: number | null } | undefined;
  return r?.last != null && Number(r.last) > Number(p.updated_at);
}

/** Mark a mission's stored packet stale (built at or before `now`), so the refresh loop rebuilds it. */
export function markPacketDirty(db: Db, mission_id: string, now: number): boolean {
  if (!MISSION_ID.test(mission_id)) return false;
  return Number(stmt(db, "UPDATE handoff_packets SET dirty = 1 WHERE packet_key = ? AND dirty = 0 AND updated_at <= ?").run(packetKey(mission_id), now).changes) > 0;
}

/**
 * Contract C2.3 (PR 4): record that the mission's check command passed (the Proof Gate's pass path, verify-gate.ts).
 * Sets the stored packet's verified_at to `at` (the passing run's time) and verify_event_id to its exec_events row, and
 * marks the packet dirty so the refresh loop rebuilds its source_verified section from the ledger. Only moves forward:
 * an older run, or the run already recorded, changes nothing. A mission with no stored packet has nothing to mark
 * (hooks never build a packet, D2; the next build reads the check from exec_events). `command` is the check as the gate
 * showed it; the table has no column for it, so it is not stored. Returns whether a row changed.
 */
export function markSourceVerified(db: Db, mission_id: string, v: { command: string; at: number; event_id: number }): boolean {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return false;
  if (!v || !Number.isFinite(v.at) || !Number.isInteger(v.event_id)) return false;
  return Number(
    stmt(db, `UPDATE handoff_packets SET verified_at = ?, verify_event_id = ?, dirty = 1
      WHERE packet_key = ? AND (verified_at IS NULL OR verified_at < ? OR (verified_at = ? AND (verify_event_id IS NULL OR verify_event_id < ?)))`)
      .run(Math.floor(v.at), v.event_id, packetKey(mission_id), Math.floor(v.at), Math.floor(v.at), v.event_id).changes,
  ) > 0;
}

/**
 * Mark the stored packets of these missions stale after a change to something a packet shows that no session activity
 * signals (engine/dispatch.ts: a task held, queued or handed over, a model mismatch recorded), so the refresh loop
 * rebuilds them. The change is already written, so every packet stored now was built before it: unlike markPacketDirty
 * there is no build-time check (a packet's updated_at can be ahead of the clock, materializeHandoff). Returns how many
 * packets were marked.
 */
export function markPacketsChanged(db: Db, mission_ids: Iterable<string | null | undefined>): number {
  let n = 0;
  for (const id of new Set(mission_ids)) {
    if (!id || !MISSION_ID.test(id)) continue;
    n += Number(stmt(db, "UPDATE handoff_packets SET dirty = 1 WHERE packet_key = ? AND dirty = 0").run(packetKey(id)).changes);
  }
  return n;
}

export interface RefreshOptions {
  /** Most packets rebuilt per call (default 4). */
  max?: number;
  /** Stop starting rebuilds once this much time has passed (default 30 ms); at least one is always tried. */
  budgetMs?: number;
  /** Missions with session activity since this time are considered (default 24 h before `now`). */
  since?: number;
  /** The clock the budget is measured on (default performance.now). */
  clock?: () => number;
  /** The home folder paths are shown under as ~ (default packetHome()). */
  home?: string;
  /** Checks the person's proofs in the constraints section (default dbProofVerifier: the ledger's own home). */
  verifier?: ProofVerifier;
}

/**
 * The refresh loop's tick: mark the packets of missions whose sessions moved since the packet was built (MAX of
 * sessions.last_active_at newer than its updated_at), then rebuild at most `max` within `budgetMs`, newest activity
 * first: missions with no packet yet, stale packets, then packets marked dirty elsewhere. Each rebuild records the
 * mission's activity through touchMission (missions.ts owns that table).
 */
export function refreshPackets(db: Db, now: number, opts: RefreshOptions = {}): { marked: number; rebuilt: number; pending: number } {
  const max = Math.max(1, Math.floor(opts.max ?? 4));
  const budgetMs = opts.budgetMs ?? 30;
  const since = opts.since ?? now - HANDOFF_WINDOW_MS;
  const clock = opts.clock ?? (() => performance.now());
  const home = opts.home ?? packetHome();
  const verifier = opts.verifier ?? dbProofVerifier(db);
  const rows = stmt(db,
    `SELECT s.mission_id AS mission_id, MAX(s.last_active_at) AS last, h.updated_at AS built, h.dirty AS dirty
     FROM sessions s LEFT JOIN handoff_packets h ON h.packet_key = 'ms:' || s.mission_id
     WHERE s.mission_id IS NOT NULL AND s.last_active_at >= ? GROUP BY s.mission_id ORDER BY last DESC, s.mission_id`,
  ).all(since) as { mission_id: string; last: number; built: number | null; dirty: number | null }[];
  const todo: string[] = [];
  const stale: string[] = [];
  for (const r of rows) {
    if (!MISSION_ID.test(r.mission_id)) continue;
    if (r.built == null || Number(r.dirty) === 1) todo.push(r.mission_id);
    else if (r.last > r.built) {
      stale.push(r.mission_id);
      todo.push(r.mission_id);
    }
  }
  let marked = 0;
  if (stale.length) {
    tx(db, () => {
      for (const id of stale) marked += Number(stmt(db, "UPDATE handoff_packets SET dirty = 1 WHERE packet_key = ? AND dirty = 0").run(packetKey(id)).changes);
    });
  }
  const listed = new Set(todo);
  for (const r of stmt(db, "SELECT mission_id FROM handoff_packets WHERE dirty = 1 ORDER BY updated_at LIMIT 100").all() as { mission_id: string | null }[]) {
    if (r.mission_id && MISSION_ID.test(r.mission_id) && !listed.has(r.mission_id)) {
      listed.add(r.mission_id);
      todo.push(r.mission_id);
    }
  }
  const t0 = clock();
  let rebuilt = 0;
  let tried = 0;
  for (const id of todo) {
    if (rebuilt >= max || (tried > 0 && clock() - t0 >= budgetMs)) break;
    tried++;
    const b = buildHandoff(db, id, now, home, verifier);
    if (!b) {
      // The mission row is gone: stop retrying its packet every tick.
      stmt(db, "UPDATE handoff_packets SET dirty = 0 WHERE packet_key = ?").run(packetKey(id));
      continue;
    }
    tx(db, () => {
      storePacket(db, id, b, now);
      touchMission(db, id, now);
    });
    rebuilt++;
  }
  return { marked, rebuilt, pending: Math.max(0, todo.length - tried) };
}
