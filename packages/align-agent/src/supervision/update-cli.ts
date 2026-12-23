// `align update <mission> --for cofounder|team|pr|jira [--window <span>] [--post-pr <n>] [--json] [--redact-blocked]`
// (PLAN PR 6 task 4, spec 5.5): a status update for a mission, written from what Align recorded, for a cofounder, a
// team, a pull request or a Jira review. It does not update Align.
//
// Order (pr6.md 4.4): parse; open the ledger read-only; resolve the mission; gather the facts (engine/updates.ts);
// render for the audience; run the human-voice pipeline (engine/human-voice.ts humanVoice) and its last check
// (finalCheck). A blocked term (a deny_outbound_terms boundary) or a failed last check exits 3 and nothing is printed,
// posted or saved; stderr names only the blocked terms the text holds, never the rest of the configured list. Then the
// text is printed. Writes come only after that: the Jira review's JSON archive, and with --post-pr the approval record
// and the External Action Ledger row (openDb).
//
// --post-pr <n> (only with --for pr) posts the receipt as one sticky comment on pull request <n> of the repository in
// the mission's folder (or this folder): a person-only command (requirePersonFor, own-args.ts LOCK_OWN) that needs a
// signed confirmation from the approval key (D34, cli_override update_post_pr) naming the repository, the pull request
// and the SHA-256 of the exact text printed above. Only then is gh run (engine/gh-comment.ts upsertStickyComment), and
// the post is recorded in the External Action Ledger as sent or failed (github_pr / pr_comment, approved_by empty: the
// signed confirmation is the person's approval). postPrReceipt is shared with `align audit --post-pr`.
//
// --for jira also saves the review as JSON in <supervision home>/updates/<mission id>/<yyyymmddThhmmssZ>-jira.json
// (folder 0700, file 0600); each save deletes that mission's saved reviews older than 90 days. --json prints the JSON.
// The saved file's path is printed on stderr ("Saved the review's JSON to ~/..."), so stdout stays the review itself.
//
// Operator jargon to strip comes from <supervision home>/updates.json `{ "strip_terms": [...] }` (read only, D7).
//
// Exit codes: 0 printed (and posted); 1 the post failed or was not approved; 2 usage or an unknown mission (up to 5
// candidates are listed); 3 a blocked term or a failed last check.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasTable, openDb, openDbReadOnly, type Db } from "./db/open.ts";
import { recordExternalAction } from "./engine/actions.ts";
import { liveBoundaries } from "./engine/boundaries.ts";
import {
  bindConfirmation, confirmCli, confirmPreflight, relaxWhat, v3ApprovalPort, v3ProofVerifier,
  type ApprovalPort, type CliOverrideCommand, type ProofVerifier, type RelaxRequest,
} from "./engine/confirm.ts";
import { upsertStickyComment } from "./engine/gh-comment.ts";
import { finalCheck, homeRelative, humanVoice, type HygieneOptions, type UpdateAudience } from "./engine/human-voice.ts";
import { getMission, MISSION_ID, missionForFolder } from "./engine/missions.ts";
import { normalizeRemoteUrl } from "./engine/mode-rules.ts";
import { termMatcher, type TermMatcher } from "./engine/text-checks.ts";
import {
  gatherUpdateFacts, missionRefFor, PR_RECEIPT_MARKER, renderCofounder, renderJira, renderPrReceipt, renderTeam, type MissionRef,
} from "./engine/updates.ts";
import { isGithubRepo } from "./engine/watches.ts";
import { parseOptions } from "./mc-cli.ts";
import { McStop, requirePersonFor } from "./mc-person.ts";
import { layout } from "./paths.ts";
import { realExec, type ExecPort } from "./platform/exec.ts";
import { serviceOffNote, serviceOffRefusal, type ServiceOff } from "./service-off.ts";
import { GH_PR_MAX } from "./platform/gh.ts";
import { DAY, resolveWindow, type ResolvedWindow } from "./time.ts";
import { gitCommonDirFor } from "./workstream.ts";

/** The first lines of `align update` with no arguments, or with no --for (exit 2). */
export const UPDATE_USAGE = [
  "Usage: align update <mission> --for cofounder|team|pr|jira [--window 24h|7d|30d] [--post-pr <n> [--allow-software-key]] [--json] [--redact-blocked]",
  "This writes a status update for a mission. It does not update Align.",
  "  <mission>          a mission id, its title or the start of it, or . for the mission of this folder",
  "  --for              who it is for: cofounder, team, pr (a pull request receipt) or jira (a review with three sections)",
  "  --window           how far back it looks (default 7d for cofounder and team, 30d for pr and jira)",
  "  --post-pr <n>      with --for pr: post the receipt as a comment on pull request <n>, after you approve it with",
  "                     your approval key (on Linux with no key yet, --allow-software-key sets one up)",
  "  --json             with --for jira: print the review as JSON",
  "  --redact-blocked   replace blocked terms by [removed] instead of stopping",
  "Approve only what you started. An agent can run this command too.",
].join("\n");

export const UPDATE_AUDIENCES: readonly UpdateAudience[] = ["cofounder", "team", "pr", "jira"];
/** Saved Jira reviews older than this are deleted when the mission's next one is saved. */
export const UPDATE_ARCHIVE_KEEP_MS = 90 * DAY;
/** The folder of a mission's saved Jira reviews, under the supervision home. */
export const UPDATE_ARCHIVE_DIR = "updates";
/** The largest updates.json read. */
export const UPDATES_CONFIG_MAX = 64 * 1024;
/** The ledger summary of a posted receipt (align update and align audit). */
export const PR_RECEIPT_SUMMARY = "Align PR receipt";
/** Missions listed when a mission reference matches none or several. */
const CANDIDATES_MAX = 5;
const ARCHIVE_NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-jira\.json$/;

export interface UpdateCliDeps {
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The update's "now" (default Date.now). */
  now?: () => number;
  /** Whether a person runs this (default: personPresentIn, the terminal and agent markers). */
  personPresent?: boolean;
  /** --post-pr: the approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  approvalPort?: ApprovalPort;
  /** The verifier boundaries and the confirmation are read with (default v3ProofVerifier of the supervision home). */
  verifier?: ProofVerifier;
  /** --post-pr: the clock the approval wait is measured with (default Date.now). */
  clock?: () => number;
  /** --post-pr: how gh runs (default realExec). */
  exec?: ExecPort;
  platform?: NodeJS.Platform;
  /** The folder `.` and --post-pr read (default process.cwd()). */
  cwd?: string;
  /** align-d is off, so newer work is missing: the text says so, and nothing is posted (mc-cli.ts). */
  serviceOff?: ServiceOff | null;
}

class Usage extends Error {}

const plain = (s: string, max = 80): string => String(s ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, max);
const sha256 = (s: string): string => crypto.createHash("sha256").update(s, "utf8").digest("hex");

/** The text for blocked terms found in a text about to be printed or posted (pr6.md 4.4 step 6). */
export function blockedTermsText(what: "update" | "receipt" | "review", terms: readonly string[]): string {
  const shown = terms.map((t) => `"${plain(t, 120)}"`).join(", ");
  return `This ${what} mentions ${terms.length === 1 ? "a blocked term" : "blocked terms"} (${shown}). Nothing was printed or posted. Remove it at the source or run again with --redact-blocked.`;
}

/** The text for a failed last check: the names of what is wrong, never the text. */
export function finalCheckText(what: "update" | "receipt" | "review", violations: readonly string[]): string {
  return `This ${what} did not pass Align's last check before it is shown to other people (${violations.join(", ")}). Nothing was printed or posted.`;
}

/**
 * Operator jargon to strip (<supervision home>/updates.json `{ "strip_terms": [...] }`). No file: none. A file that
 * cannot be read or is not that shape stops the command (McStop exit 2): text meant for other people is not written
 * without the terms the person asked to keep out of it.
 */
export function readStripTerms(supervisionHome: string): string[] {
  const file = path.join(supervisionHome, "updates.json");
  let raw: string;
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) return [];
    if (!st.isFile() || st.size > UPDATES_CONFIG_MAX) throw new Error("not a small file");
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new McStop(`Align could not read ${file} (${plain((err as Error)?.message, 120)}).`, 2, "Fix the file or remove it; nothing was printed or posted.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const terms = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { strip_terms?: unknown }).strip_terms : null;
  if (terms === undefined) return [];
  if (!Array.isArray(terms) || terms.some((t) => typeof t !== "string")) {
    throw new McStop(`${file} is not { "strip_terms": ["..."] }.`, 2, "Fix the file or remove it; nothing was printed or posted.");
  }
  return (terms as string[]).map((t) => t.trim()).filter(Boolean);
}

/**
 * The terms of every live deny_outbound_terms boundary that stops or asks (an observe-only boundary never stops text),
 * whatever its channels, repositories or missions: an update can be pasted anywhere. Null when there are none.
 */
export function blockedMatcher(db: Db | null, verifier: ProofVerifier, now: number): TermMatcher | null {
  if (!db || !hasTable(db, "permanent_boundaries")) return null;
  const terms: string[] = [];
  for (const b of liveBoundaries(db, verifier, now)) {
    if (b.kind === "deny_outbound_terms" && b.enforcement !== "observe") terms.push(...(b.config.terms ?? []));
  }
  return terms.length ? termMatcher(terms) : null;
}

/** Every string value in a JSON value, run through humanVoice; the blocked terms found, each once. */
function cleanJson(v: unknown, o: HygieneOptions, found: Set<string>, violations: Set<string>): unknown {
  if (typeof v === "string") {
    const r = humanVoice(v, o);
    for (const t of r.blocked) found.add(t);
    for (const x of finalCheck(r.text, o)) violations.add(x);
    return r.text;
  }
  if (Array.isArray(v)) return v.map((x) => cleanJson(x, o, found, violations));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = cleanJson(x, o, found, violations);
    return out;
  }
  return v;
}

/** Text through humanVoice and finalCheck: the clean text, or McStop exit 3 naming the blocked terms or violations. */
export function cleanForPeople(text: string, o: HygieneOptions, what: "update" | "receipt" | "review"): string {
  const r = humanVoice(text, o);
  if (r.blocked.length && !o.redactBlocked) throw new McStop(blockedTermsText(what, r.blocked), 3);
  const bad = finalCheck(r.text, o);
  if (bad.length) throw new McStop(finalCheckText(what, bad), 3);
  return r.text;
}

/**
 * A Jira review (engine/updates.ts renderJira) cleaned for people: every string of its JSON through humanVoice and
 * finalCheck, then its Markdown through cleanForPeople. A blocked term (unless redactBlocked) or a failed last check in
 * either throws McStop exit 3 naming only the blocked terms or the violations, so nothing is printed or saved.
 */
export function cleanJiraReview(j: { readonly markdown: string; readonly json: unknown }, o: HygieneOptions): { markdown: string; jsonText: string } {
  const found = new Set<string>();
  const bad = new Set<string>();
  const cleaned = cleanJson(j.json, o, found, bad);
  if (found.size && !o.redactBlocked) throw new McStop(blockedTermsText("review", [...found]), 3);
  if (bad.size) throw new McStop(finalCheckText("review", [...bad]), 3);
  return { markdown: cleanForPeople(j.markdown, o, "review"), jsonText: `${JSON.stringify(cleaned, null, 2)}\n` };
}

// ---- the mission ---------------------------------------------------------------------------------------------------

const slug = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

interface MissionPick { readonly id: string | null; readonly candidates: readonly { id: string; title: string }[] }

/**
 * A mission reference: a mission id, `.` (the mission of `cwd`), a title (case ignored), or the start of a title or of
 * its slug when only one mission has it. Otherwise the candidates: the missions it matched, else the most recently
 * updated ones, at most 5.
 */
export function resolveMissionRef(db: Db | null, ref: string, cwd: string, now: number): MissionPick {
  if (!db || !hasTable(db, "missions")) return { id: null, candidates: [] };
  if (MISSION_ID.test(ref)) {
    const m = getMission(db, ref);
    if (m) return { id: m.mission_id, candidates: [] };
  } else if (ref === ".") {
    let m = null;
    try {
      m = missionForFolder(db, cwd, now);
    } catch {
      m = null;
    }
    if (m) return { id: m.mission_id, candidates: [] };
  }
  const all = db.prepare("SELECT mission_id, title FROM missions ORDER BY updated_at DESC, mission_id LIMIT 5000").all() as { mission_id: string; title: string }[];
  const want = ref.trim().toLowerCase();
  const wantSlug = slug(ref);
  const pick = (rows: typeof all): MissionPick | null => (rows.length === 1 ? { id: rows[0].mission_id, candidates: [] } : null);
  if (ref !== "." && want) {
    const exact = all.filter((m) => m.title.toLowerCase() === want || (wantSlug && slug(m.title) === wantSlug));
    const one = pick(exact);
    if (one) return one;
    const prefix = exact.length ? exact : all.filter((m) => m.title.toLowerCase().startsWith(want) || (wantSlug && slug(m.title).startsWith(wantSlug)));
    const p = pick(prefix);
    if (p) return p;
    if (prefix.length) return { id: null, candidates: prefix.slice(0, CANDIDATES_MAX).map((m) => ({ id: m.mission_id, title: m.title })) };
  }
  return { id: null, candidates: all.slice(0, CANDIDATES_MAX).map((m) => ({ id: m.mission_id, title: m.title })) };
}

// ---- posting to a pull request (shared with align audit --post-pr) ---------------------------------------------------

const GITHUB_HOSTS: ReadonlySet<string> = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const REMOTE_ORDER = ["upstream", "github", "origin"];

/** A git remote URL as owner/name when it is on github.com; else null. */
function githubRepoOfUrl(url: string): string | null {
  const n = normalizeRemoteUrl(url);
  if (!n) return null;
  const at = n.indexOf("/");
  if (at < 0 || !GITHUB_HOSTS.has(n.slice(0, at))) return null;
  const repo = n.slice(at + 1);
  return isGithubRepo(repo) ? repo : null;
}

/**
 * The GitHub repository (owner/name) of the folder's git repository, read from its git settings with no program run:
 * the remote gh chose for the folder (`gh-resolved`), else the first of upstream, github and origin on github.com, else
 * the only remote on github.com. Null when there is none.
 */
export function githubRepoOf(folder: string): string | null {
  const common = gitCommonDirFor(folder);
  if (!common) return null;
  let text: string;
  try {
    const file = path.join(common, "config");
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const remotes = new Map<string, { url: string | null; resolved: string | null }>();
  let current: { url: string | null; resolved: string | null } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (sec) {
      current = sec[1].toLowerCase() === "remote" && sec[2] ? { url: null, resolved: null } : null;
      if (current) remotes.set(sec[2]!, current);
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].replace(/\s+[#;].*$/, "").trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
    const key = kv[1].toLowerCase();
    if (key === "url" && current.url === null) current.url = v;
    else if (key === "gh-resolved") current.resolved = v;
  }
  for (const r of remotes.values()) {
    if (!r.resolved) continue;
    if (r.resolved === "base") {
      const repo = r.url ? githubRepoOfUrl(r.url) : null;
      if (repo) return repo;
    } else if (isGithubRepo(r.resolved)) return r.resolved;
  }
  for (const name of REMOTE_ORDER) {
    const r = remotes.get(name);
    const repo = r?.url ? githubRepoOfUrl(r.url) : null;
    if (repo) return repo;
  }
  const on = [...new Set([...remotes.values()].map((r) => (r.url ? githubRepoOfUrl(r.url) : null)).filter((x): x is string => !!x))];
  return on.length === 1 ? on[0] : null;
}

export interface PostPrInput {
  readonly env: NodeJS.ProcessEnv;
  /** The supervision home: the ledger and the approval key. */
  readonly home: string;
  /** The repository's folder. */
  readonly folder: string;
  readonly pr: number;
  readonly marker: string;
  /** The whole comment, cleaned, starting with marker: exactly the text printed above. */
  readonly body: string;
  readonly command: Extract<CliOverrideCommand, "update_post_pr" | "audit_post_pr">;
  readonly mission_id: string | null;
  readonly allowSoftwareKey: boolean;
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
  readonly now: () => number;
  readonly approvalPort?: ApprovalPort;
  readonly verifier?: ProofVerifier;
  readonly clock?: () => number;
  readonly exec?: ExecPort;
  readonly platform: NodeJS.Platform;
}

/** A receipt other people read is not posted from a record that may lack the newest work. */
export function refusePostWhileOff(off: ServiceOff | null | undefined): void {
  if (!off) return;
  const no = serviceOffRefusal(off, "nothing was posted");
  throw new McStop(no.message, 1, no.hint);
}

/** The approval window's statement for a receipt post: the repository, the pull request and the text's hash. */
export function postPrStatement(repo: string, pr: number, sha: string): string {
  return `Post Align's receipt as a comment on pull request #${pr} of ${repo} on GitHub, from your GitHub account? `
    + `It is the text printed in your terminal (SHA-256 ${sha.slice(0, 12)}). An earlier Align receipt of yours on that pull request is replaced.`;
}

/** The request that only names the command, for the checks made before anything is asked. */
export function postPrPreflight(command: PostPrInput["command"]): RelaxRequest {
  return { kind: "cli_override", what: relaxWhat("cli_override", { command, target: "preflight", sha256: "0".repeat(64) }), statement: "" };
}

/**
 * Post `body` to pull request `pr` (PLAN PR 6 task 4): the folder's GitHub repository from its git settings, the
 * person's signed confirmation of that repository, pull request and text (cli_override, bound once to
 * `<command>:<owner>/<name>#<pr>`), the sticky comment (gh), then the ledger row, sent or failed. Returns 0 posted, 1
 * not posted; refusals before gh runs throw McStop (exit 1) and run no gh.
 */
export async function postPrReceipt(o: PostPrInput): Promise<0 | 1> {
  const repo = githubRepoOf(o.folder);
  if (!repo) {
    throw new McStop("Align could not tell which GitHub repository this folder belongs to, so nothing was posted.", 1,
      "Run it in the repository's folder; its upstream or origin remote must be on github.com.");
  }
  if (!o.body.startsWith(o.marker)) throw new McStop(finalCheckText("receipt", ["marker"]), 3);
  const target = `${repo}#${o.pr}`;
  const sha = sha256(o.body);
  const ownVerifier = o.verifier ? null : v3ProofVerifier(o.home, { now: o.now });
  const verifier = o.verifier ?? ownVerifier!;
  try {
    const port = o.approvalPort ?? v3ApprovalPort(o.env, { allowSoftwareKey: o.allowSoftwareKey, platform: o.platform, now: o.now });
    const request: RelaxRequest = { kind: "cli_override", what: relaxWhat("cli_override", { command: o.command, target, sha256: sha }), statement: postPrStatement(repo, o.pr, sha) };
    confirmPreflight(o.env, port, request);
    fs.mkdirSync(o.home, { recursive: true, mode: 0o700 });
    const db = openDb(layout(o.home).db);
    try {
      const askedAt = o.now();
      const proof = await confirmCli(o.env, port, db, verifier, request, askedAt, o.clock ?? Date.now);
      if (!bindConfirmation(db, proof, `${o.command}:${target}`, askedAt)) throw new McStop("That approval was already used, so nothing was posted.", 1, "Run the command again.");
      const res = await upsertStickyComment(o.exec ?? realExec(o.env), { cwd: o.folder, repo, pr: o.pr, marker: o.marker, body: o.body, env: o.env });
      recordExternalAction(db, {
        channel: "github_pr", operation: "pr_comment", recipient_or_target: target, subject_or_summary: PR_RECEIPT_SUMMARY,
        status: res.ok ? "sent" : "failed", receipt_url: res.ok ? res.url : null, payload_sha256: sha, mission_id: o.mission_id,
      }, o.now());
      if (!res.ok) {
        o.err(`align: The receipt was not posted to pull request #${o.pr} of ${repo}: ${res.error}\n`);
        return 1;
      }
      o.out(`Posted to pull request #${o.pr} of ${repo} (${res.action === "updated" ? "updated your earlier receipt" : "new comment"}): ${res.url}\n`);
      return 0;
    } finally {
      db.close();
    }
  } finally {
    ownVerifier?.close();
  }
}

/**
 * A pull request number from 1 to GH_PR_MAX, or a usage error. The upper bound is upsertStickyComment's own
 * (engine/gh-comment.ts), checked here so a number it would refuse never reaches the approval window or the ledger.
 */
export function prNumberOf(v: string, fail: (m: string) => never): number {
  const s = v.replace(/^#/, "");
  const n = /^\d{1,10}$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > GH_PR_MAX) fail(`--post-pr takes a pull request number such as 12 (got ${plain(v, 30)}).`);
  return n;
}

// ---- the Jira archive ------------------------------------------------------------------------------------------------

const stamp = (t: number): string => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");

/**
 * A folder of the supervision home archiveJira may write in: made 0700 when missing, refused when it is a link or not a
 * folder (an agent that can write in the home could plant a link at updates/ or updates/<mission> to send the write
 * elsewhere), and on macOS and Linux chmod 0700 only once lstat proved it is a real folder. Returns its lstat.
 */
function archiveDir(dir: string, parents: boolean, label: string): fs.Stats {
  let st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) {
    try {
      fs.mkdirSync(dir, { recursive: parents, mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${label} is a link or not a folder, so Align did not write there`);
  if (process.platform !== "win32" && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return st;
}

/**
 * Save the review's JSON (0600, folder 0700) and delete that mission's saved reviews older than 90 days (by the time in
 * their names). Returns the file. Nothing here follows a link an agent could plant in the supervision home: each folder
 * is lstat'ed first (archiveDir); the JSON goes to a new temporary file opened with O_CREAT|O_EXCL|O_NOFOLLOW, then is
 * renamed onto the name (a rename replaces a directory entry and never writes through a link); a link or any other
 * non-file already at the name is refused, and an older review of the same second is replaced. The prune runs only
 * while the mission's folder is still the one checked (same device and inode), removes only regular files (a folder or
 * a link with an archive's name is left alone), and is best effort: the review is saved and printed by then, so a prune
 * that fails is reported through `warn` (one line) and the file is still returned.
 */
export function archiveJira(supervisionHome: string, mission_id: string, json: string, now: number, warn?: (text: string) => void): string {
  if (!MISSION_ID.test(mission_id)) throw new TypeError("archiveJira: not a mission id");
  const base = path.join(supervisionHome, UPDATE_ARCHIVE_DIR);
  const dir = path.join(base, mission_id);
  archiveDir(supervisionHome, true, "the supervision home");
  archiveDir(base, false, UPDATE_ARCHIVE_DIR);
  const checked = archiveDir(dir, false, `${UPDATE_ARCHIVE_DIR}/${mission_id}`);
  const file = path.join(dir, `${stamp(now)}-jira.json`);
  const there = fs.lstatSync(file, { throwIfNoEntry: false });
  if (there && (there.isSymbolicLink() || !there.isFile())) {
    throw new Error(`something other than a saved review is at ${UPDATE_ARCHIVE_DIR}/${mission_id}/${path.basename(file)}, so Align did not write there`);
  }
  const tmp = `${file}.align-tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      fs.writeSync(fd, json);
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  let failed = 0;
  let reason = "";
  try {
    const still = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!still || still.isSymbolicLink() || still.dev !== checked.dev || still.ino !== checked.ino) return file;
    for (const name of fs.readdirSync(dir)) {
      const m = ARCHIVE_NAME.exec(name);
      if (!m) continue;
      const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      if (!(now - at > UPDATE_ARCHIVE_KEEP_MS)) continue;
      const old = path.join(dir, name);
      try {
        if (fs.lstatSync(old, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(old);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        failed++;
        reason ||= plain((e as Error)?.message, 160);
      }
    }
  } catch (e) {
    failed++;
    reason ||= plain((e as Error)?.message, 160);
  }
  if (failed) warn?.(`align update: the review was saved, but Align could not remove ${failed === 1 ? "an older saved review" : "older saved reviews"} (${reason}).\n`);
  return file;
}

/** The line that says where a Jira review's JSON was saved (stderr), with the person's home written as `~`. */
export function archiveSavedText(file: string, home: string | null, platform: NodeJS.Platform): string {
  return `Saved the review's JSON to ${plain(homeRelative(file, home, platform), 400)}\n`;
}

// ---- the command -----------------------------------------------------------------------------------------------------

/** Run `align update <argv>`. See the file header for the exit codes. */
export async function updateCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: UpdateCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => void process.stdout.write(s));
  const err = deps.err ?? ((s: string) => void process.stderr.write(s));
  try {
    return await run(argv, env, deps, out, err);
  } catch (e) {
    if (e instanceof Usage) {
      err(`align update: ${e.message}\n${UPDATE_USAGE}\n`);
      return 2;
    }
    if (e instanceof McStop) {
      err(`align: ${e.message}${e.hint ? ` ${e.hint}` : ""}\n`);
      return e.code;
    }
    throw e;
  }
}

async function run(argv: readonly string[], env: NodeJS.ProcessEnv, deps: UpdateCliDeps, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const fail = (m: string): never => {
    throw new Usage(m);
  };
  if (!argv.length) {
    err(`${UPDATE_USAGE}\n`);
    return 2;
  }
  const p = parseOptions(argv, { one: ["for", "window", "post-pr"], flags: ["json", "redact-blocked", "allow-software-key", "help"] }, fail);
  if (p.flags.has("help")) {
    out(`${UPDATE_USAGE}\n`);
    return 0;
  }
  const audience = p.one.get("for");
  if (audience === undefined) {
    err(`${UPDATE_USAGE}\n`);
    return 2;
  }
  if (!(UPDATE_AUDIENCES as readonly string[]).includes(audience)) fail(`--for takes cofounder, team, pr or jira (got ${plain(audience, 30)}).`);
  const aud = audience as UpdateAudience;
  if (p.pos.length !== 1) fail(p.pos.length ? `align update takes one mission (got ${p.pos.length}).` : "align update needs a mission: its id, its title, or . for this folder's mission.");
  const postRaw = p.one.get("post-pr");
  if (postRaw !== undefined && aud !== "pr") fail("--post-pr works with --for pr.");
  if (p.flags.has("json") && aud !== "jira") fail("--json works with --for jira.");
  if (p.flags.has("allow-software-key") && postRaw === undefined) fail("--allow-software-key works with --post-pr.");
  const pr = postRaw === undefined ? null : prNumberOf(postRaw, fail);
  const now = (deps.now ?? Date.now)();
  const winSpec = p.one.get("window") ?? (aud === "pr" || aud === "jira" ? "30d" : "7d");
  let win: ResolvedWindow;
  try {
    win = resolveWindow(winSpec, now);
  } catch {
    throw new Usage(`invalid window "${plain(winSpec, 30)}": use a duration from 1m to 365d, such as 24h, 7d or 30d.`);
  }
  const platform = deps.platform ?? process.platform;
  // Posting is the person's own: an agent is told so before anything is read, and Windows (no approval key) is refused
  // before anything is printed.
  if (pr !== null) {
    requirePersonFor("align update --post-pr", env, deps.personPresent);
    refusePostWhileOff(deps.serviceOff);
    confirmPreflight(env, { platform: deps.approvalPort?.platform ?? platform }, postPrPreflight("update_post_pr"));
  }

  const supHome = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined, platform).home;
  const cwd = deps.cwd ?? process.cwd();
  const home = env.HOME || os.homedir();
  const stripTerms = readStripTerms(supHome);

  const ownVerifier = deps.verifier ? null : v3ProofVerifier(supHome, deps.now ? { now: deps.now } : {});
  const verifier = deps.verifier ?? ownVerifier!;
  let body: string;
  let jsonText: string | null = null;
  let m: MissionRef;
  try {
    let db: Db | null = null;
    try {
      db = openDbReadOnly(layout(supHome, platform).db);
    } catch (e) {
      throw new McStop(`Align could not read its ledger read-only (${plain((e as Error)?.message, 160)}).`, 1, "Nothing was printed or posted.");
    }
    try {
      const picked = resolveMissionRef(db, p.pos[0], cwd, now);
      const ref = picked.id && db ? missionRefFor(db, picked.id) : null;
      if (!ref || !db) {
        const lines = picked.candidates.map((c) => `  ${c.id}  ${plain(c.title, 80)}`);
        err(`align update: no single mission matches "${plain(p.pos[0], 60)}".${lines.length ? ` ${picked.candidates.length === 1 ? "A mission" : "Missions"} Align knows:\n${lines.join("\n")}` : " Align has no missions recorded yet."}\nRun align mission list to see them all.\n`);
        return 2;
      }
      m = ref;
      const what = aud === "pr" ? "receipt" : aud === "jira" ? "review" : "update";
      const facts = gatherUpdateFacts(db, m, { now, window: win, home, platform, audience: aud, ...(deps.serviceOff ? { off: serviceOffNote(deps.serviceOff, what) } : {}) });
      const o: HygieneOptions = { audience: aud, home, platform, stripTerms, blocked: blockedMatcher(db, verifier, now), redactBlocked: p.flags.has("redact-blocked") };
      if (aud === "jira") {
        const j = cleanJiraReview(renderJira(facts, now), o);
        body = j.markdown;
        jsonText = j.jsonText;
      } else {
        const raw = aud === "cofounder" ? renderCofounder(facts, now) : aud === "team" ? renderTeam(facts, now) : renderPrReceipt(facts, now);
        body = cleanForPeople(raw, o, what);
      }
    } finally {
      db?.close();
    }
  } finally {
    ownVerifier?.close();
  }

  // Printed only once every check passed; then the writes.
  out(p.flags.has("json") && jsonText !== null ? jsonText : body.endsWith("\n") ? body : `${body}\n`);
  if (jsonText !== null) {
    let file: string;
    try {
      file = archiveJira(supHome, m.id, jsonText, now, err);
    } catch (e) {
      err(`align update: Align could not save the review's JSON (${plain((e as Error)?.message, 160)}).\n`);
      return 1;
    }
    // On stderr, so stdout stays exactly the review (Markdown, or the JSON with --json) for a pipe or a paste.
    err(archiveSavedText(file, home, platform));
  }
  if (pr === null) return 0;
  const folder = m.repo_root && isDir(m.repo_root) ? m.repo_root : cwd;
  return await postPrReceipt({
    env, home: supHome, folder, pr, marker: PR_RECEIPT_MARKER, body, command: "update_post_pr", mission_id: m.id,
    allowSoftwareKey: p.flags.has("allow-software-key"), out, err, now: deps.now ?? Date.now, platform,
    ...(deps.approvalPort ? { approvalPort: deps.approvalPort } : {}), ...(deps.verifier ? { verifier: deps.verifier } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}), ...(deps.exec ? { exec: deps.exec } : {}),
  });
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
