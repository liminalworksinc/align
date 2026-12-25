// Mission updates for people (spec 5.5, PLAN PR 6 task 3): the facts `align update` and `align audit --pr-receipt`
// report, and the four renderers (cofounder, team, pr, jira). Read only: nothing here writes a table (D13), starts a
// program or calls a model. The caller (update-cli.ts) runs humanVoice and then finalCheck over every rendered string
// before anything is printed or posted.
//
// Facts come from the ledger alone, through the engine/status.ts readers (verificationFor, checkLabel, narrativeFacts,
// latestOutcome) with a mission Where: the workstreams of the mission's sessions, and only those sessions' rows (two
// repositories with the same folder name and branch share a workstream id; engine/handoff.ts missionWhere does the
// same). Commits come from exec_spans.git_milestones_json, spend from spend_events of the mission's sessions, sends and
// holds from external_actions, questions from escalations, sign-offs from person-confirmed rows. Text written by an
// agent (session goals, recent assistant messages) appears only in the agent-reported bucket: at most 4 items of 200
// characters, each made inert by plainAgentText. Every other string is cleaned as it is read: controls stripped,
// Markdown links and HTML neutralized, secrets redacted, home paths replaced, dashes replaced; files are shown relative
// to the repository, or to the lane worktree they were edited in (missionRoots), and a file outside both is left out.
//
// Output is deterministic for a fixed `now`: every list has a total order and every time is printed in UTC.
import path from "node:path";
import type { Db } from "../db/open.ts";
import { readStmt, stmt } from "../db/open.ts";
import { displayModel } from "../spend/tiers.ts";
import { DAY, HOUR, iso, type ResolvedWindow } from "../time.ts";
import { listActions, LIST_ACTIONS_MAX, RESULT_LOOKBACK_MS, resultAt, type ActionRow } from "./actions.ts";
import { harnessLabel, humanVoice, maskRecipient, plainAgentText, repoRelative, type UpdateAudience } from "./human-voice.ts";
import { PENDING_TTL_MS } from "./mc-thresholds.ts";
import { getMission } from "./missions.ts";
import { ranNoTests } from "./check-words.ts";
import { besideText, checkLabel, checkoutsText, checkTexts, latestOutcome, narrativeFacts, openCheckText, partialRecordFor, partialText, STUCK_WINDOW_MS, verificationFor, type LastCheck, type OpenCheck, type Where } from "./status.ts";
import { clipText } from "./watches.ts";
import { formatPrUiCheckLine, latestFreshMissionUiEvidence } from "./ui-evidence.ts";
import { resolveRepo } from "../workstream.ts";

/** First line of a PR receipt. Distinct from v3/share-card.ts's `align-receipt:v1` and the audit receipt's marker. */
export const PR_RECEIPT_MARKER = "<!-- align-pr-receipt:v1 -->";
/** The last line of every PR receipt. */
export const PR_RECEIPT_FOOTER = "Generated locally by Align from recorded tool results. No source code or prompts are included.";
/** Files listed by name in a PR receipt before "+N more". */
export const PR_RECEIPT_FILES_MAX = 15;
export const AGENT_ITEMS_MAX = 4;
export const AGENT_TEXT_MAX = 200;
const CHECKS_MAX = 10;
const COMMITS_MAX = 20;
const FILES_MAX = 50;
/** Distinct edited files read for one update (newest first); files_total counts within these. */
export const FILES_READ_MAX = 2_000;
const MODELS_MAX = 10;
const ACTIONS_EACH_MAX = 20;
const RESOLVED_MAX = 10;
const SIGNOFFS_MAX = 10;
const QUESTIONS_MAX = 5;

export interface MissionRef {
  readonly id: string; readonly title: string; readonly repo_root: string | null; readonly git_branch: string | null;
  readonly pr_number: number | null; readonly ticket_id: string | null; readonly status: string; readonly verify_cmd: string | null; readonly created_at: number;
}
export interface ActionLine { readonly channel: string; readonly operation: string; readonly target: string; readonly summary: string | null; readonly at: number; readonly url: string | null }
export type VerificationWord = "check_passed" | "failing" | "stuck_loop" | "unverified" | "idle";
/** What the mission's pull request watch last saw (engine/watches.ts github_pr rows); null when nothing is known. */
export type PrCi = "passing" | "failing" | "pending" | "merged" | "closed" | null;
export type UnresolvedKind = "failing_check" | "unverified_edits" | "stuck_loop" | "question" | "owner_question" | "pending_approval" | "collision" | "alert" | "unfinished_check";

export interface UpdateFacts {
  readonly mission: MissionRef & { readonly repo_label: string | null; readonly verify_label: string | null };
  readonly window: { readonly from: number; readonly to: number };
  readonly verification: { readonly state: VerificationWord; readonly check: string | null; readonly at: number | null; readonly tally: string | null;
    readonly no_result?: string; readonly no_result_why?: OpenCheck["why"];
    /** The check command the person chose, when only it counts. */
    readonly chosen?: string;
    /** Checks that do not decide the state (a linter, one in another checkout), in words. */
    readonly beside?: string;
    /** With several checkouts: how many are in which state, and the branch of the one the state is about. */
    readonly checkouts?: string;
    readonly branch?: string;
    /** All the work was in checkouts that landed or were removed since: the last check there in words, or empty. */
    readonly over?: string };
  /** Newest run of each check in each checkout, newest first, at most 10. */
  readonly checks: readonly { readonly label: string; readonly status: "passed" | "failed"; readonly at: number; readonly afterLastEdit: boolean }[];
  /** Observed commits, newest first, at most 20. */
  readonly commits: readonly { readonly sha7: string; readonly subject: string; readonly at: number }[];
  /** How many distinct commits the window holds (commits lists at most 20 of them). */
  readonly commits_total: number;
  /** Files edited inside the repository, relative to it, newest first, at most 50. */
  readonly files: readonly { readonly path: string; readonly edits: number }[];
  /** How many files inside the repository were edited (files holds at most 50), counted over the newest FILES_READ_MAX edited files. */
  readonly files_total: number;
  readonly models: readonly { readonly harness: string; readonly model: string; readonly requests: number }[];
  readonly spend: { readonly priced_micros: number; readonly unpriced_requests: number; readonly basis: "metered" | "estimated" | "mixed" | "none" };
  /**
   * Sends, drafts and failures whose result came in the window (dated by the result, not by when a held send was held),
   * and holds still waiting: at most 20 of each, newest first. A held send's `at` is its hold time; a result's is the
   * time of the result.
   */
  readonly external: { readonly sent: readonly ActionLine[]; readonly drafted: readonly ActionLine[]; readonly failed: readonly ActionLine[]; readonly pending: readonly ActionLine[] };
  /** How many of each `external` list the window holds in all, by channel (the lists stop at 20); github_pr is split by operation (actionKey). */
  readonly external_totals: { readonly sent: Readonly<Record<string, number>>; readonly drafted: Readonly<Record<string, number>>; readonly failed: Readonly<Record<string, number>>; readonly pending: Readonly<Record<string, number>> };
  readonly resolved: readonly string[];
  readonly unresolved: readonly { readonly kind: UnresolvedKind; readonly text: string }[];
  readonly agentReported: readonly { readonly harness: string; readonly kind: "goal" | "summary"; readonly text: string; readonly at: number }[];
  readonly signoffs: readonly { readonly what: string; readonly method: string | null; readonly at: number }[];
  readonly pr_ci: PrCi;
  /** The file a live repeating failure is about (repository-relative when inside it), for the stuck-loop next step. */
  readonly stuck_file: string | null;
  /** The last line of the deciding check's own output (engine/status.ts latestOutcome), cleaned; the Jira evidence. */
  readonly check_evidence: string | null;
  /** What this text lacks: calls the sessions lost, or that align-d is off and since when. One clause, no full stop. */
  readonly not_recorded: string | null;
  /** Concise honest UI check line for fresh passive lane UI evidence (never includes local screenshot paths). */
  readonly ui_check?: string | null;
}

export interface RubricItem { readonly kind: string; readonly text: string; readonly at: string | null; readonly evidence: string | null }
export interface JiraRubricV1 {
  readonly schema: "align.update.jira.v1"; readonly generated_at: string;
  readonly mission: { id: string; title: string; branch: string | null; pr: number | null; ticket: string | null };
  readonly window: { from: string; to: string };
  /** UpdateFacts.not_recorded; left out when nothing is missing. */
  readonly not_recorded?: string;
  readonly source_verified: readonly RubricItem[]; readonly agent_reported: readonly RubricItem[]; readonly unresolved: readonly RubricItem[];
}

// ---- Reading -----------------------------------------------------------------------------------------------------------

/**
 * The mission's rows in tables that carry workstream_id and session_id (exec_events, exec_spans, sessions,
 * spend_events). Also ui/state.ts, for the same verification reading in Mission Control.
 */
export function missionWhere(mission_id: string): Where {
  return {
    sql: "workstream_id IN (SELECT DISTINCT workstream_id FROM sessions WHERE mission_id = ?) AND session_id IN (SELECT session_id FROM sessions WHERE mission_id = ?)",
    args: [mission_id, mission_id],
  };
}

const MISSION_SESSIONS = "SELECT session_id FROM sessions WHERE mission_id = ?";

const prOf = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const textOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** A query that can fail on a ledger older than the table it reads gives the fallback instead. */
function tolerant<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * The mission as the renderers need it: engine/missions.ts getMission, plus the pull request and ticket from the
 * missions row, else from the newest of its sessions that recorded one (engine/actions.ts notePrNumber). Null for an
 * unknown or malformed id.
 */
export function missionRefFor(db: Db, mission_id: string): MissionRef | null {
  const m = getMission(db, mission_id);
  if (!m) return null;
  const own = tolerant(() => stmt(db, "SELECT pr_number, ticket_id FROM missions WHERE mission_id = ?").get(mission_id) as { pr_number: unknown; ticket_id: unknown } | undefined, undefined);
  const ses = tolerant(() => stmt(db,
    "SELECT pr_number, ticket_id FROM sessions WHERE mission_id = ? AND (pr_number IS NOT NULL OR ticket_id IS NOT NULL) ORDER BY last_active_at DESC, session_id LIMIT 1",
  ).get(mission_id) as { pr_number: unknown; ticket_id: unknown } | undefined, undefined);
  return {
    id: m.mission_id, title: m.title, repo_root: m.repo_root, git_branch: m.git_branch,
    pr_number: prOf(own?.pr_number) ?? prOf(ses?.pr_number), ticket_id: textOf(own?.ticket_id) ?? textOf(ses?.ticket_id),
    status: m.status, verify_cmd: m.verify_cmd, created_at: m.created_at,
  };
}

interface Clean { readonly home: string | null; readonly platform: NodeJS.Platform }

/**
 * One line of text that came from outside Align's own templates (a title, a commit subject, a check name, a send's
 * subject): made inert (plainAgentText), then humanVoice with nothing audience-specific (paths, secrets, dashes), then
 * clipped to `max` characters.
 */
function field(v: unknown, max: number, c: Clean): string {
  const raw = typeof v === "string" ? v : "";
  if (!raw.trim()) return "";
  const inert = plainAgentText(raw, Math.max(max * 4, 400));
  const t = humanVoice(inert, { audience: "pr", home: c.home, platform: c.platform, stripTerms: [], blocked: null, redactBlocked: false }).text;
  return clipText(t.replace(/\s+/g, " ").trim(), max);
}

/** The last path segment, cleaned. */
function baseName(file: string, c: Clean): string {
  const parts = file.split(/[\\/]+/).filter(Boolean);
  return field(parts[parts.length - 1] ?? file, 80, c);
}

/** Lane folders read for one update: more than any mission makes. */
const LANE_ROOTS_MAX = 200;

/**
 * The folders a mission's files are shown relative to: its main checkout first, then the worktree of every lane filed
 * under it (lanes rows of any status: a landed or dropped lane's edits still count for the window), then the folder of
 * any of its sessions that sits in the main checkout's managed lane folder (<parent>/<base>.worktrees/<name>, engine/
 * lanes.ts worktreeFor). A lane worktree is a sibling of the main checkout, never inside it, so without these every edit
 * made in a lane would read as outside the repository. Empty when the mission has no repository.
 */
export function missionRoots(db: Db, m: MissionRef, platform: NodeJS.Platform): string[] {
  if (typeof m.repo_root !== "string" || !m.repo_root.trim()) return [];
  const api = platform === "win32" ? path.win32 : path.posix;
  const main = platform === "win32" ? m.repo_root : m.repo_root.replace(/\\/g, "/");
  if (!api.isAbsolute(main)) return [m.repo_root];
  const resolved = api.resolve(main);
  const managed = api.join(api.dirname(resolved), `${api.basename(resolved)}.worktrees`);
  const same = (a: string, b: string): boolean => (platform === "win32" || platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const inManaged = (p: string): boolean => {
    const f = platform === "win32" ? p : p.replace(/\\/g, "/");
    return api.isAbsolute(f) && same(api.dirname(api.resolve(f)), managed);
  };
  const lanes = tolerant(() => (stmt(db, `SELECT worktree_path FROM lanes WHERE mission_id = ? ORDER BY created_at, lane_id LIMIT ${LANE_ROOTS_MAX}`)
    .all(m.id) as { worktree_path: unknown }[]).map((r) => r.worktree_path), [] as unknown[]);
  const sessions = tolerant(() => (stmt(db, `SELECT DISTINCT repo_root FROM sessions WHERE mission_id = ? AND repo_root IS NOT NULL LIMIT ${LANE_ROOTS_MAX}`)
    .all(m.id) as { repo_root: unknown }[]).map((r) => r.repo_root), [] as unknown[]);
  const out = [m.repo_root];
  for (const p of [...lanes, ...sessions]) {
    if (typeof p !== "string" || !inManaged(p) || out.some((x) => same(x, p))) continue;
    out.push(p);
  }
  return out;
}

/** A file relative to the first of `roots` that holds it ("src/a.ts" for a main checkout or lane file), else null. */
function rootRelative(file: string, roots: readonly string[], platform: NodeJS.Platform): string | null {
  for (const root of roots) {
    const rel = repoRelative(file, root, platform);
    if (rel !== null) return rel;
  }
  return null;
}

/** A file for a person: relative to the repository (or the lane worktree) when inside one, else its base name. */
function fileLabel(file: string, roots: readonly string[], c: Clean): string {
  const rel = rootRelative(file, roots, c.platform);
  return rel !== null ? field(rel, 160, c) : baseName(file, c);
}

/** How a person's sign-off was given (engine/confirm.ts ApprovalMethod). */
const METHOD_WORDS: Readonly<Record<string, string>> = Object.freeze({ touch_id: "Touch ID", tty_ed25519: "terminal confirmation", remote_token: "phone approval" });

/**
 * A channel in a sentence ("the held email", "2 Slack messages"). The github_pr channel covers every GitHub write an
 * agent or Align makes (a new pull request, a comment, a review, a merge, an edit, a gh api call), so it is worded by
 * its operation (actionKey): only opening a pull request is "a GitHub pull request".
 */
const CHANNEL_NOUNS: Readonly<Record<string, string>> = Object.freeze({
  email: "email", slack: "Slack message", chat: "chat message", github_pr: "GitHub pull request", github_push: "git push",
  github_pr_comment: "GitHub comment", github_pr_review: "pull request review", github_pr_merge: "pull request merge", github_pr_change: "GitHub change",
  gdrive: "Google Drive change", linkedin: "LinkedIn post", buffer: "Buffer post", form: "web form submission", cloud_vm: "cloud machine",
  package_registry: "package release", deploy: "deploy", calendar: "calendar invite", issue_tracker: "issue tracker change", other: "outside action",
});
const noun = (key: string): string => (Object.hasOwn(CHANNEL_NOUNS, key) ? CHANNEL_NOUNS[key] : CHANNEL_NOUNS.other);

/**
 * The CHANNEL_NOUNS key for an action: its channel, except github_pr, which is split by operation (gh `pr_create`,
 * `pr_comment`, `pr_merge`, `api_post`; MCP `create_pull_request`, `add_issue_comment`, `merge_pull_request`; Align's
 * own receipt is `pr_comment`). Underscores or spaces (ActionLine.operation has spaces) both match.
 */
export function actionKey(channel: string, operation: string | null | undefined): string {
  if (channel !== "github_pr") return channel;
  const op = String(operation ?? "").toLowerCase().replace(/[\s_]+/g, "_");
  if (/(?:^|_)comment(?:_|$)/.test(op)) return "github_pr_comment";
  if (/(?:^|_)merge(?:_|$)/.test(op)) return "github_pr_merge";
  if (/(?:^|_)review(?:_|$)/.test(op)) return "github_pr_review";
  if (op === "pr_create" || op === "create_pull_request") return "github_pr";
  return "github_pr_change";
}
/** What an action line is, in a sentence ("GitHub comment", "email"). */
const lineNoun = (l: { readonly channel: string; readonly operation: string }): string => noun(actionKey(l.channel, l.operation));
const nouns = (channel: string): string => {
  const n = noun(channel);
  return /(?:sh|ch|s|x)$/.test(n) ? `${n}es` : `${n}s`;
};

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function actionLine(r: ActionRow, c: Clean): ActionLine {
  const url = typeof r.receipt_url === "string" && /^https:\/\/[^\s"'<>\\^`{|}]+$/.test(r.receipt_url) && r.receipt_url.length <= 400 ? r.receipt_url : null;
  return {
    channel: r.channel,
    operation: field(String(r.operation ?? "").replace(/_/g, " "), 60, c) || "send",
    target: field(maskRecipient(String(r.recipient_or_target ?? "")), 80, c) || "an unknown recipient",
    summary: field(r.subject_or_summary, 80, c) || null,
    at: resultAt(r),
    url,
  };
}

/**
 * What the mission's newest github_pr watch for this pull request last saw (engine/watches.ts, workers/watchdog.ts).
 * Also ui/state.ts, for a mission's pull request line.
 */
export function prCiFor(db: Db, mission_id: string, pr: number | null): PrCi {
  if (pr === null) return null;
  const rows = tolerant(() => stmt(db,
    "SELECT target_json, last_state_hash FROM watches WHERE mission_id = ? AND kind = 'github_pr' ORDER BY COALESCE(last_checked_at, created_at) DESC, watch_id LIMIT 20",
  ).all(mission_id) as { target_json: string; last_state_hash: string | null }[], []);
  for (const r of rows) {
    let t: unknown;
    try {
      t = JSON.parse(r.target_json);
    } catch {
      continue;
    }
    if (!t || typeof t !== "object" || (t as { pr?: unknown }).pr !== pr) continue;
    const h = String(r.last_state_hash ?? "");
    if (h === "merged" || h === "closed") return h;
    if (h.startsWith("fail:")) return "failing";
    if (h.startsWith("pass:")) return "passing";
    if (/^(?:pending|none|unread):/.test(h)) return "pending";
  }
  return null;
}

/** A word of a check label that names a place on this machine: an absolute or home path (POSIX, a drive, a UNC share). */
const PLACE_WORD = /^(?:~(?=[\\/]|$)|[\\/]|[A-Za-z]:(?:[\\/]|$))/;
/** engine/status.ts checkLabel's " on <host>" for a check run over ssh. */
const ON_HOST = / on \S+$/;

/**
 * A check's label (engine/status.ts checkLabel, else the command's first words) with nothing in it that says where it
 * ran: a word that is an absolute or home path becomes its path relative to the mission's repository (or lane
 * worktree) when inside one, else its last segment; and for a text that leaves this machine (`keepHost` false: the PR
 * receipt and the Jira review) checkLabel's " on <host>" is dropped. A folder or host name in a posted check table can
 * name a client. "pytest /data/clients/acme/tests" is "pytest tests".
 */
function checkText(raw: string, roots: readonly string[], c: Clean, keepHost: boolean): string {
  const words = (keepHost ? raw : raw.replace(ON_HOST, "")).split(/\s+/).filter(Boolean);
  return words.map((w) => {
    if (!PLACE_WORD.test(w)) return w;
    const full = /^~(?=[\\/]|$)/.test(w) && c.home ? c.home + w.slice(1) : w;
    const rel = full.startsWith("~") ? null : rootRelative(full, roots, c.platform);
    if (rel !== null) return rel;
    return w.split(/[\\/]+/).filter(Boolean).pop() ?? ".";
  }).join(" ");
}

/**
 * Everything the four renderers show, read from the ledger. `window` bounds every list (`to` exclusive, as in the
 * engine/status.ts readers); a held send stays listed while it is still waiting (PENDING_TTL_MS from its time), even
 * when it was held before the window. `home` and `platform` decide how paths are written. `audience` is who reads it:
 * for the PR receipt and the Jira review (and when it is not given) a check run over ssh is not named with its host.
 */
export function gatherUpdateFacts(db: Db, m: MissionRef, o: { now: number; window: ResolvedWindow; home: string | null; platform: NodeJS.Platform; audience?: UpdateAudience; off?: string }): UpdateFacts {
  const c: Clean = { home: o.home, platform: o.platform };
  const keepHost = o.audience === "cofounder" || o.audience === "team";
  const win = o.window;
  const now = o.now;
  const w = missionWhere(m.id);
  const v = verificationFor(db, w, win, now);
  const partial = tolerant(() => partialRecordFor(db, w, win), null);
  const roots = missionRoots(db, m, c.platform);

  // Checks: the newest run of each in each checkout, and which failed earlier in the window and pass now.
  const runs = readStmt(db, "exec_events",
    `SELECT ts, status, cmd_prefix, target, repo_root, git_branch, check_dirs, error_summary, verify_tail FROM exec_events WHERE ${w.sql} AND is_verify = 1 AND status IN ('ok','error') AND ts >= ? AND ts < ?
     ORDER BY ts DESC, event_id DESC LIMIT 500`,
  ).all(...w.args, win.from, win.to) as { ts: number; status: "ok" | "error"; cmd_prefix: string | null; target: string | null; repo_root: string | null; git_branch: string | null; check_dirs: string | null; error_summary: string | null; verify_tail: string | null }[];
  const newest = new Map<string, { label: string; checkout: string; status: "ok" | "error"; at: number; failedBefore: boolean }>();
  const branches = new Map<string, string | null>();
  const labels = new Map<string, string>();
  const shown = (raw: string): string => field(checkText(raw, roots, c, keepHost), 60, c) || "a check";
  for (const r of runs) {
    if (ranNoTests(r)) continue;
    for (const [other, text] of checkTexts(r)) {
      if (text.nothing || (text.outside && r.repo_root)) continue;
      const checkout = other || r.repo_root || "";
      if (!branches.has(checkout) || (!other && r.git_branch && !branches.get(checkout))) branches.set(checkout, other ? resolveRepo(other, now).git_branch : r.git_branch);
      const rawLabel = text.label ?? "";
      let label = labels.get(rawLabel);
      if (label === undefined) labels.set(rawLabel, (label = shown(rawLabel)));
      const known = newest.get(`${checkout}\n${label}`);
      if (!known) newest.set(`${checkout}\n${label}`, { label, checkout, status: r.status, at: Number(r.ts), failedBefore: false });
      else if (r.status === "error") known.failedBefore = true;
    }
  }
  const inBranch = (name: string | null): string => ` in ${(name && field(name, 60, c)) || "another checkout"}`;
  for (const r of newest.values()) if (branches.size > 1) r.label += inBranch(branches.get(r.checkout) ?? null);
  const lastEdit = v.last_edit_at;
  const checks = [...newest.values()]
    .sort((a, b) => b.at - a.at || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
    .slice(0, CHECKS_MAX)
    .map((r) => ({ label: r.label, status: r.status === "ok" ? "passed" as const : "failed" as const, at: r.at, afterLastEdit: lastEdit === null || r.at >= lastEdit }));
  // A check that started after the last edit and has no result: said next to the one that has (LIM-2597).
  const no_result = v.open_check ? shown(v.open_check.command ?? "") : null;
  const decisive = v.last_check ? shown(v.last_check.command ?? "") : null;
  const ran = (b: LastCheck): string => besideText({ beside: [{ ...b, command: shown(b.command ?? "") }] }, (at) => `at ${utc(at)}`);
  const other = v.checkouts?.other_check;
  const others = v.beside.filter((b) => !b.outside);
  const beside = [...(other ? [`${ran(other)}${inBranch(other.in)}`] : []), ...others.map(ran)].join(", ");

  // The deciding check's own output, last line only (Jira evidence).
  const outcome = tolerant(() => latestOutcome(db, w, win, v.last_check), { tail: null, commit: null });
  const tailLine = outcome.tail ? outcome.tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? null : null;
  const check_evidence = tailLine ? field(tailLine, 160, c) || null : null;

  // Commits.
  const spans = stmt(db,
    `SELECT git_milestones_json FROM exec_spans WHERE ${w.sql} AND git_milestones_json IS NOT NULL AND ended_at >= ? ORDER BY ended_at DESC, span_id LIMIT 100`,
  ).all(...w.args, win.from) as { git_milestones_json: string }[];
  const seen = new Map<string, { sha7: string; subject: string; at: number }>();
  for (const r of spans) {
    let list: unknown;
    try {
      list = JSON.parse(r.git_milestones_json);
    } catch {
      continue;
    }
    for (const ms of Array.isArray(list) ? (list as { sha?: unknown; subject?: unknown; at?: unknown }[]) : []) {
      const sha = typeof ms?.sha === "string" ? ms.sha.toLowerCase() : "";
      const at = Number(ms?.at);
      if (!/^[0-9a-f]{7,64}$/.test(sha) || !Number.isFinite(at) || at < win.from || at >= win.to) continue;
      const key = sha.slice(0, 7);
      const prev = seen.get(key);
      if (!prev || prev.at < at) seen.set(key, { sha7: key, subject: field(ms.subject, 120, c), at });
    }
  }
  const commits = [...seen.values()].sort((a, b) => b.at - a.at || (a.sha7 < b.sha7 ? -1 : 1)).slice(0, COMMITS_MAX);
  const commits_total = seen.size;

  // Files inside the repository.
  const edits = stmt(db,
    `SELECT target, COUNT(*) AS n, MAX(ts) AS last FROM exec_events
     WHERE ${w.sql} AND kind = 'file_edit' AND ts >= ? AND ts < ? AND status IN ('ok','unconfirmed') AND target IS NOT NULL
     GROUP BY target ORDER BY last DESC, target LIMIT ${FILES_READ_MAX}`,
  ).all(...w.args, win.from, win.to) as { target: string; n: number; last: number }[];
  const byPath = new Map<string, { edits: number; last: number }>();
  for (const r of edits) {
    const rel = rootRelative(r.target, roots, c.platform);
    if (rel === null) continue;
    const cur = byPath.get(rel) ?? { edits: 0, last: 0 };
    cur.edits += Number(r.n) || 0;
    cur.last = Math.max(cur.last, Number(r.last) || 0);
    byPath.set(rel, cur);
  }
  const allFiles = [...byPath.entries()].sort((a, b) => b[1].last - a[1].last || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // Only the files that are shown are cleaned (humanVoice per path); the rest are counted.
  const files = allFiles.slice(0, FILES_MAX).map(([p, x]) => ({ path: field(p, 160, c) || "a file", edits: x.edits }));

  // Models and spend.
  const models = (tolerant(() => stmt(db,
    `SELECT harness, model, COUNT(*) AS n FROM spend_events WHERE ${w.sql} AND ts >= ? AND ts < ? GROUP BY harness, model ORDER BY n DESC, harness, model LIMIT ${MODELS_MAX}`,
  ).all(...w.args, win.from, win.to) as { harness: string; model: string; n: number }[], []))
    .map((r) => ({ harness: harnessLabel(r.harness), model: field(displayModel(r.model), 80, c) || "unnamed model", requests: Number(r.n) || 0 }));
  const sp = tolerant(() => stmt(db,
    `SELECT SUM(CASE WHEN pricing_basis IN ('metered','estimated') THEN COALESCE(cost_micros, 0) ELSE 0 END) AS priced,
            SUM(pricing_basis = 'unpriced') AS unpriced, SUM(pricing_basis = 'metered') AS metered, SUM(pricing_basis = 'estimated') AS estimated
     FROM spend_events WHERE ${w.sql} AND ts >= ? AND ts < ?`,
  ).get(...w.args, win.from, win.to) as { priced: number | null; unpriced: number | null; metered: number | null; estimated: number | null }, { priced: 0, unpriced: 0, metered: 0, estimated: 0 });
  const metered = Number(sp.metered) || 0;
  const estimated = Number(sp.estimated) || 0;
  const spend = {
    priced_micros: Math.max(0, Math.round(Number(sp.priced) || 0)),
    unpriced_requests: Number(sp.unpriced) || 0,
    basis: (metered && estimated ? "mixed" : metered ? "metered" : estimated ? "estimated" : "none") as UpdateFacts["spend"]["basis"],
  };

  // External actions: sends, drafts and failures whose result came in the window; holds still waiting; holds decided in
  // the window. A hold is decided within PENDING_TTL_MS of its own time (expireActions ends it after that), and its
  // send follows within RESULT_LOOKBACK_MS, so reading from that long before the window start finds a hold made before
  // the window and approved, denied or sent inside it. A result row is dated by its result (actions.ts resultAt): a
  // held send keeps its hold time in ts when its retry is sent.
  const since = Math.min(win.from, now) - RESULT_LOOKBACK_MS;
  const rows = tolerant(() => listActions(db, { mission_id: m.id, since, limit: LIST_ACTIONS_MAX }), [] as ActionRow[]);
  const resultIn = (status: string) => (r: ActionRow): boolean => r.status === status && resultAt(r) >= win.from && resultAt(r) < win.to;
  const waiting = (r: ActionRow): boolean => r.status === "pending_approval" && r.ts + PENDING_TTL_MS > now && r.ts < win.to;
  const byOutcome = (a: ActionRow, b: ActionRow): number => resultAt(b) - resultAt(a) || (a.action_id < b.action_id ? 1 : a.action_id > b.action_id ? -1 : 0);
  const pick = (f: (r: ActionRow) => boolean): ActionLine[] => rows.filter(f).sort(byOutcome).slice(0, ACTIONS_EACH_MAX).map((r) => actionLine(r, c));
  const external = { sent: pick(resultIn("sent")), drafted: pick(resultIn("drafted")), failed: pick(resultIn("failed")), pending: pick(waiting) };
  // The counts the sentences and the receipt state, from every matching row (the lists above stop at 20): a COUNT over
  // the mission's rows, so even a window with more rows than one listActions read holds is counted in full.
  const external_totals = actionTotals(db, m.id, since, win, now) ?? {
    sent: channelCounts(rows.filter(resultIn("sent"))), drafted: channelCounts(rows.filter(resultIn("drafted"))),
    failed: channelCounts(rows.filter(resultIn("failed"))), pending: channelCounts(rows.filter(waiting)),
  };

  // Questions.
  const open = tolerant(() => stmt(db,
    `SELECT harness, kind, created_at FROM escalations WHERE status = 'open' AND created_at < ? AND (kind <> 'owner_question' OR expires_at IS NULL OR expires_at > ?)
       AND session_id IN (${MISSION_SESSIONS}) ORDER BY kind = 'owner_question', created_at DESC, escalation_id LIMIT ${QUESTIONS_MAX}`,
  ).all(win.to, now, m.id) as { harness: string; kind: string; created_at: number }[], []);
  const answered = tolerant(() => stmt(db,
    `SELECT harness, kind FROM escalations WHERE status = 'answered' AND resolved_at >= ? AND resolved_at < ? AND session_id IN (${MISSION_SESSIONS}) ORDER BY resolved_at DESC, escalation_id LIMIT ${QUESTIONS_MAX}`,
  ).all(win.from, win.to, m.id) as { harness: string; kind: string }[], []);

  // A live repeating failure and the file it is about.
  const loop = tolerant(() => stmt(db,
    `SELECT thrashed_file, waste_reason FROM exec_spans WHERE ${w.sql} AND is_waste = 1 AND is_open = 1 AND ended_at >= ? ORDER BY ended_at DESC, span_id LIMIT 1`,
  ).get(...w.args, now - STUCK_WINDOW_MS) as { thrashed_file: string | null; waste_reason: string | null } | undefined, undefined);
  const stuck_file = loop?.thrashed_file ? fileLabel(loop.thrashed_file, roots, c) || null : null;

  // Collisions with another session on the same file.
  const pairs = tolerant(() => stmt(db,
    `SELECT target, session_a, session_b, last_ts FROM collisions WHERE last_ts >= ? AND first_ts < ?
       AND (session_a IN (${MISSION_SESSIONS}) OR session_b IN (${MISSION_SESSIONS})) ORDER BY last_ts DESC, target LIMIT 50`,
  ).all(win.from, win.to, m.id, m.id) as { target: string; session_a: string; session_b: string; last_ts: number }[], []);
  const collided = new Map<string, Set<string>>();
  for (const p of pairs) {
    const label = fileLabel(p.target, roots, c);
    if (!label) continue;
    const set = collided.get(label) ?? new Set<string>();
    set.add(p.session_a).add(p.session_b);
    collided.set(label, set);
  }

  const pr = prOf(m.pr_number);
  const pr_ci = prCiFor(db, m.id, pr);

  // Decided holds.
  const decided = rows.filter((r) => (r.status === "denied" && r.updated_at >= win.from && r.updated_at < win.to) || (r.approved_at !== null && r.approved_at >= win.from && r.approved_at < win.to));

  // Resolved.
  const resolved: string[] = [];
  for (const r of [...newest.values()].sort((a, b) => (a.label < b.label ? -1 : 1))) if (r.failedBefore && r.status === "ok") resolved.push(`${r.label} passes again`);
  for (const a of answered) resolved.push(`${harnessLabel(a.harness)}'s question ${a.kind === "owner_question" ? "to the goal's owner " : ""}was answered`);
  for (const r of decided) {
    const line = actionLine(r, c);
    resolved.push(`The held ${lineNoun(line)} to ${line.target} was ${r.status === "denied" ? "denied" : "approved"}`);
  }

  // Unresolved, most urgent first.
  const unresolved: { kind: UnresolvedKind; text: string }[] = [];
  if (v.state === "failing" && v.last_check) {
    const exit = Number.isInteger(v.last_check.exit_code) ? ` (exit ${v.last_check.exit_code})` : "";
    unresolved.push({ kind: "failing_check", text: `${decisive} failed${exit} at ${utc(v.last_check.at)}${v.checkouts ? inBranch(v.checkouts.branch) : ""}` });
  }
  for (const b of others) if (b.status === "error") unresolved.push({ kind: "failing_check", text: ran(b) });
  if (v.state === "stuck_loop") {
    const reason = loop?.waste_reason ? field(loop.waste_reason, 120, c) : "";
    unresolved.push({ kind: "stuck_loop", text: `An agent keeps repeating the same step${stuck_file ? ` in ${stuck_file}` : ""}${reason ? `: ${reason}` : ""}` });
  }
  if (v.state === "unverified") {
    unresolved.push({ kind: "unverified_edits", text: `${v.last_check ? `Code changed after the last ${decisive} run` : "Code changed and no test, build or type check ran on it"}${beside ? ` (${beside})` : ""}` });
  }
  if (no_result) {
    const o = v.open_check!;
    unresolved.push({ kind: "unfinished_check", text: o.why === "no_result" ? `${no_result} started at ${utc(o.at)} and has no result Align can see` : openCheckText({ command: no_result, why: o.why }, `at ${utc(o.at)}`) });
  }
  for (const p of external.pending) unresolved.push({ kind: "pending_approval", text: `The held ${lineNoun(p)} to ${p.target}${p.summary ? ` (${p.summary})` : ""} is waiting for approval` });
  for (const q of open) {
    const since = `(since ${utc(Number(q.created_at))})`;
    // The goal's owner answers this one in the workspace, so it is no decision for the person here (openDecisions).
    if (q.kind === "owner_question") unresolved.push({ kind: "owner_question", text: `${harnessLabel(q.harness)}'s question is waiting on the goal's owner ${since}` });
    else unresolved.push({ kind: "question", text: `${harnessLabel(q.harness)} asked a question that has no answer yet ${since}` });
  }
  for (const [file, sessions] of [...collided.entries()].slice(0, 3)) unresolved.push({ kind: "collision", text: `${file} was edited by ${plural(sessions.size, "session")} at the same time` });
  if (pr !== null && pr_ci === "failing") unresolved.push({ kind: "alert", text: `CI is failing on PR #${pr}` });

  // Sign-offs: holds a person approved, and the mission's own confirmations (Mission Pass, check command).
  const signoffs: { what: string; method: string | null; at: number }[] = [];
  for (const r of rows) {
    if (r.approved_at === null || r.approved_by === null || r.approved_at < win.from || r.approved_at >= win.to) continue;
    const line = actionLine(r, c);
    signoffs.push({ what: `Approved the held ${lineNoun(line)} to ${line.target}`, method: r.approval_method ? METHOD_WORDS[r.approval_method] ?? null : null, at: r.approved_at });
  }
  const confirmations = tolerant(() => stmt(db,
    `SELECT confirmation_id, kind, method, decided_at FROM human_confirmations
     WHERE decided_at >= ? AND decided_at < ? AND (bound_to = ?
       OR confirmation_id IN (SELECT verify_cmd_proof_id FROM missions WHERE mission_id = ? AND verify_cmd_proof_id IS NOT NULL)
       OR confirmation_id IN (SELECT mission_pass_proof_id FROM missions WHERE mission_id = ? AND mission_pass_proof_id IS NOT NULL))
     ORDER BY decided_at DESC, confirmation_id LIMIT ${SIGNOFFS_MAX}`,
  ).all(win.from, win.to, m.id, m.id, m.id) as { confirmation_id: string; kind: string; method: string; decided_at: number }[], []);
  const verifyProof = tolerant(() => (stmt(db, "SELECT verify_cmd_proof_id AS p FROM missions WHERE mission_id = ?").get(m.id) as { p: string | null } | undefined)?.p ?? null, null);
  for (const r of confirmations) {
    const what = r.kind === "mission_pass" ? "Gave this mission a Mission Pass"
      : r.confirmation_id === verifyProof ? "Chose the check command"
      : r.kind === "mode_relax" ? "Relaxed a mode for this mission"
      : "Confirmed a change to this mission";
    signoffs.push({ what, method: METHOD_WORDS[r.method] ?? null, at: Number(r.decided_at) });
  }
  signoffs.sort((a, b) => b.at - a.at || (a.what < b.what ? -1 : a.what > b.what ? 1 : 0));

  // Agent-reported: the newest session goal, then the newest distinct assistant messages of the window.
  const agentReported: { harness: string; kind: "goal" | "summary"; text: string; at: number }[] = [];
  const goal = tolerant(() => stmt(db,
    `SELECT harness, session_goal, last_active_at FROM sessions WHERE mission_id = ? AND session_goal IS NOT NULL AND last_active_at >= ? ORDER BY last_active_at DESC, session_id LIMIT 1`,
  ).get(m.id, win.from) as { harness: string; session_goal: string; last_active_at: number } | undefined, undefined);
  const agentSeen = new Set<string>();
  if (goal) {
    const text = field(goal.session_goal, AGENT_TEXT_MAX, c);
    if (text) {
      agentSeen.add(text);
      agentReported.push({ harness: harnessLabel(goal.harness), kind: "goal", text, at: Number(goal.last_active_at) });
    }
  }
  const recent = tolerant(() => stmt(db,
    `SELECT harness, recent_assistant_json FROM sessions WHERE mission_id = ? AND last_active_at >= ? AND recent_assistant_json IS NOT NULL ORDER BY last_active_at DESC, session_id LIMIT 20`,
  ).all(m.id, win.from) as { harness: string; recent_assistant_json: string }[], []);
  const said: { harness: string; ts: number; text: string }[] = [];
  for (const r of recent) {
    let list: unknown;
    try {
      list = JSON.parse(r.recent_assistant_json);
    } catch {
      continue;
    }
    for (const e of Array.isArray(list) ? (list as { ts?: unknown; text?: unknown }[]) : []) {
      const ts = Number(e?.ts);
      if (typeof e?.text !== "string" || !Number.isFinite(ts) || ts < win.from || ts >= win.to) continue;
      said.push({ harness: r.harness, ts, text: e.text });
    }
  }
  said.sort((a, b) => b.ts - a.ts || (a.harness < b.harness ? -1 : a.harness > b.harness ? 1 : 0) || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  for (const s of said) {
    if (agentReported.length >= AGENT_ITEMS_MAX) break;
    const text = field(s.text, AGENT_TEXT_MAX, c);
    if (!text || agentSeen.has(text)) continue;
    agentSeen.add(text);
    agentReported.push({ harness: harnessLabel(s.harness), kind: "summary", text, at: s.ts });
  }

  const nf = tolerant(() => narrativeFacts(db, w, win, allFiles.length, 0), null);
  const tally = nf && nf.commands > 0 ? `${plural(nf.commands, "command")} run${nf.commands_failed ? `, ${nf.commands_failed} failed` : ""}` : null;

  // Fresh passive UI evidence (never includes screenshot files or local filesystem paths).
  const freshUi = tolerant(() => latestFreshMissionUiEvidence(db, m.id, win), null);
  const rawUiLine = freshUi ? formatPrUiCheckLine(freshUi) : null;
  const ui_check = rawUiLine ? field(rawUiLine, 200, c) || null : null;

  const repoParts = (m.repo_root ?? "").split(/[\\/]+/).filter(Boolean);
  return {
    mission: {
      id: m.id,
      title: field(m.title, 80, c) || "this mission",
      repo_root: m.repo_root,
      git_branch: m.git_branch ? field(m.git_branch, 80, c) || null : null,
      pr_number: pr,
      ticket_id: m.ticket_id ? field(m.ticket_id, 40, c) || null : null,
      status: m.status,
      verify_cmd: m.verify_cmd,
      created_at: m.created_at,
      repo_label: repoParts.length ? field(repoParts[repoParts.length - 1], 80, c) || null : null,
      verify_label: m.verify_cmd ? field(checkText(checkLabel(m.verify_cmd) ?? "", roots, c, keepHost), 60, c) || null : null,
    },
    window: { from: win.from, to: win.to },
    verification: {
      state: v.state, check: decisive, at: v.last_check?.at ?? null, tally, ...(no_result ? { no_result, no_result_why: v.open_check!.why } : {}),
      ...(v.chosen ? { chosen: shown(checkLabel(v.chosen) ?? v.chosen) } : {}), ...(beside ? { beside } : {}),
      ...(v.checkouts ? { checkouts: checkoutsText(v.checkouts), branch: inBranch(v.checkouts.branch).slice(4) } : {}), ...(v.over ? { over: v.last_check ? ran(v.last_check) : "" } : {}),
    },
    checks,
    commits,
    commits_total,
    files,
    files_total: allFiles.length,
    models,
    spend,
    external,
    external_totals,
    resolved: resolved.slice(0, RESOLVED_MAX),
    unresolved,
    agentReported,
    signoffs: signoffs.slice(0, SIGNOFFS_MAX),
    pr_ci,
    stuck_file,
    check_evidence,
    not_recorded: [o.off, partial && partialText(partial)].filter(Boolean).join("; ") || null,
    ...(ui_check ? { ui_check } : {}),
  };
}

/** How many rows of a list there are per channel (actionKey: github_pr by operation). */
function channelCounts(rows: readonly ActionRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const key = actionKey(r.channel, r.operation);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/**
 * The full counts behind UpdateFacts.external, per status and channel, read with one grouped COUNT over the mission's
 * rows (ext_actions_mission). Null when the ledger cannot answer (gatherUpdateFacts then counts the rows it read).
 */
function actionTotals(db: Db, mission_id: string, since: number, win: { from: number; to: number }, now: number): UpdateFacts["external_totals"] | null {
  return tolerant(() => {
    const rows = stmt(db,
      `SELECT status, channel, operation, COUNT(*) AS n FROM external_actions
       WHERE mission_id = ? AND ts >= ? AND (
         (status IN ('sent','drafted','failed') AND MAX(ts, COALESCE(updated_at, 0)) >= ? AND MAX(ts, COALESCE(updated_at, 0)) < ?)
         OR (status = 'pending_approval' AND ts > ? AND ts < ?))
       GROUP BY status, channel, operation`,
    ).all(mission_id, since, win.from, win.to, now - PENDING_TTL_MS, win.to) as { status: string; channel: string; operation: string; n: number }[];
    const out = { sent: {} as Record<string, number>, drafted: {} as Record<string, number>, failed: {} as Record<string, number>, pending: {} as Record<string, number> };
    for (const r of rows) {
      const list = r.status === "pending_approval" ? out.pending : r.status === "sent" ? out.sent : r.status === "drafted" ? out.drafted : out.failed;
      const key = actionKey(r.channel, r.operation);
      list[key] = (list[key] ?? 0) + (Number(r.n) || 0);
    }
    return out;
  }, null);
}

/** The sum of a per-channel count. */
const total = (counts: Readonly<Record<string, number>>): number => Object.values(counts).reduce((n, x) => n + x, 0);

// ---- Wording -----------------------------------------------------------------------------------------------------------

/** "2026-11-20 10:05 UTC". */
function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function windowWords(win: { from: number; to: number }): string {
  const span = Math.max(0, win.to - win.from);
  const days = span / DAY;
  if (days >= 1 && Math.abs(days - Math.round(days)) < 0.01) return Math.round(days) === 1 ? "the last day" : `the last ${Math.round(days)} days`;
  const hours = Math.max(1, Math.round(span / HOUR));
  return hours === 1 ? "the last hour" : `the last ${hours} hours`;
}

function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** "1 email and 2 Slack messages" for counts by channel. */
function countByChannel(counts: Readonly<Record<string, number>>): string {
  return listWords(Object.entries(counts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([ch, n]) => `${n} ${n === 1 ? noun(ch) : nouns(ch)}`));
}

function verificationSentence(f: UpdateFacts): string {
  const { no_result: open, no_result_why: why } = f.verification;
  const none = !open ? "" : why === "no_tests" ? `The latest ${open} run ran no tests.` : why === "failures_in_output" ? `The latest ${open} run exited 0, but its output reports failures.` : `Align has no result for the latest ${open} run.`;
  const { beside, checkouts } = f.verification;
  return [decidingCheckSentence(f), beside && `Other checks: ${beside}.`, checkouts && `Its checkouts: ${checkouts}.`, none].filter(Boolean).join(" ");
}

function decidingCheckSentence(f: UpdateFacts): string {
  const v = f.verification;
  const check = v.check ?? "the check";
  const there = v.branch ? ` in ${v.branch}` : "";
  switch (v.state) {
    case "check_passed":
      return `${check} passed after the latest change${there}.`;
    case "failing":
      return `${check} is failing${there} (last run ${v.at !== null ? utc(v.at) : "unknown"}).`;
    case "stuck_loop":
      return `An agent keeps repeating the same step${f.stuck_file ? ` in ${f.stuck_file}` : ""}.`;
    case "unverified":
      return v.chosen ? `${v.chosen}, this mission's check command, has not passed since the latest changes${there}.`
        : v.check ? `The latest changes${there} came after the last ${check} run and have not been checked yet.` : `No test, build or type check has run on the latest changes${there} yet.`;
    default:
      return v.over !== undefined ? `The checkout it worked in landed or was removed since${v.over && `; the last check there: ${v.over}`}.` : f.files_total ? "None of the edits touched code, so there was nothing to test." : "";
  }
}

function workSentence(f: UpdateFacts): string {
  const parts: string[] = [];
  if (f.files_total) parts.push(`edited ${plural(f.files_total, "file")}`);
  if (f.commits_total) parts.push(`made ${plural(f.commits_total, "commit")}`);
  if (!parts.length) return "No files were edited and no commits were made.";
  const latest = f.commits[0]?.subject;
  return `Agents ${parts.join(" and ")}${latest ? `, the latest "${latest}"` : ""}.`;
}

function externalSentences(f: UpdateFacts): string[] {
  const out: string[] = [];
  const t = f.external_totals;
  if (total(t.sent)) out.push(`Sent ${countByChannel(t.sent)}.`);
  if (total(t.drafted)) out.push(`Drafted ${countByChannel(t.drafted)}.`);
  if (total(t.failed)) out.push(`${plural(total(t.failed), "send")} failed.`);
  const n = total(t.pending);
  if (n) out.push(`${plural(n, "outgoing message")} ${n === 1 ? "is" : "are"} waiting for approval.`);
  return out;
}

/** "Agent compute: about $1.25 (estimated), plus 2 requests Align could not price." */
function computeSentence(f: UpdateFacts): string {
  const s = f.spend;
  if (s.priced_micros <= 0 && s.unpriced_requests <= 0) return "Agent compute: none recorded.";
  if (s.priced_micros <= 0) return `Agent compute: Align could not price the ${plural(s.unpriced_requests, "request")} it recorded.`;
  const amount = s.priced_micros < 10_000 ? "less than $0.01" : `about $${(s.priced_micros / 1_000_000).toFixed(2)}`;
  const unpriced = s.unpriced_requests > 0 ? `, plus ${plural(s.unpriced_requests, "request")} Align could not price` : "";
  return `Agent compute: ${amount} (${s.basis === "metered" ? "metered" : "estimated"})${unpriced}.`;
}

/**
 * At most two next steps, from the first rules that apply, in this order (PLAN PR 6 task 3): a held send, a failing
 * check, a live repeating failure, unchecked edits, failing CI on the pull request, checked work without a pull
 * request, a pull request whose CI passes, and otherwise the next task.
 */
export function nextSteps(f: UpdateFacts): string[] {
  const out: string[] = [];
  const add = (s: string): void => {
    if (out.length < 2 && !out.includes(s)) out.push(s);
  };
  const held = f.external.pending[0];
  if (held) add(`Decide on the held ${lineNoun(held)} (${held.summary ?? held.target})`);
  const v = f.verification;
  if (v.state === "failing") add(`Fix the failing ${v.check ?? "check"} run`);
  if (v.state === "stuck_loop") {
    const file = f.stuck_file ? f.stuck_file.split(/[\\/]+/).filter(Boolean).pop() ?? f.stuck_file : null;
    add(`Break the repeated failure in ${file ?? "the current step"}`);
  }
  if (v.state === "unverified") add(`Run ${f.mission.verify_label ?? v.check ?? "the tests"} on the latest changes`);
  const pr = f.mission.pr_number;
  if (pr !== null && f.pr_ci === "failing") add(`Fix CI on PR #${pr}`);
  if (v.state === "check_passed" && pr === null) add(`Open a pull request for ${f.mission.git_branch ?? f.mission.title}`);
  if (pr !== null && f.pr_ci === "passing") add(`Get PR #${pr} reviewed and merged`);
  add(`Pick the next task for ${f.mission.title}`);
  return out;
}

/** What waits on the person: held sends, then open questions (at most 5). */
export function openDecisions(f: UpdateFacts): string[] {
  return f.unresolved.filter((u) => u.kind === "pending_approval" || u.kind === "question").slice(0, 5).map((u) => u.text);
}

const numbered = (items: readonly string[]): string => items.map((s, i) => `${i + 1}) ${s}.`).join(" ");

function statusText(f: UpdateFacts, now: number, withSpend: boolean): string {
  const sentences = [
    `Update on ${f.mission.title} for ${windowWords(f.window)} (as of ${utc(now)}).`,
    workSentence(f),
    verificationSentence(f),
    ...externalSentences(f),
    f.resolved.length ? `Resolved: ${f.resolved.slice(0, 3).join("; ")}.` : "",
    withSpend ? computeSentence(f) : "",
  ].filter(Boolean);
  const blocks = [...(f.not_recorded ? [`${f.not_recorded}.`] : []), sentences.join(" "), `Next: ${numbered(nextSteps(f))}`];
  const decisions = openDecisions(f);
  if (decisions.length) blocks.push(`Open decisions: ${numbered(decisions)}`);
  return `${blocks.join("\n\n")}\n`;
}

/** One paragraph of progress, `Next: 1) ... 2) ...`, then `Open decisions: ...` when any; with the compute estimate. */
export function renderCofounder(f: UpdateFacts, now: number): string {
  return statusText(f, now, true);
}

/** The cofounder text without spend. */
export function renderTeam(f: UpdateFacts, now: number): string {
  return statusText(f, now, false);
}

// ---- Markdown ------------------------------------------------------------------------------------------------------------

/** Text as Markdown prose: no raw HTML (a stray `<!--` would hide the rest of a comment). */
const md = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/**
 * On GitHub, `@name` (or `@org/team`) notifies that account after any character that is not a letter, digit or
 * underscore (a space, `*`, `[`, `:`, a quote, `/`), and `owner/repo#12` puts a link to this pull request in another
 * repository's timeline. A receipt does neither: each is wrapped as inline code, where GitHub links neither.
 * - Backticks in the text become apostrophes first, so no code span of the text's own can open or close around the
 *   wrapping (`x @name` would otherwise end the agent's span and leave the mention live).
 * - Every backslash is doubled (Markdown shows `\\` as one backslash), so a backslash in the text cannot escape the
 *   wrapping's opening backtick (`\@name` would otherwise leave no code span and the mention live; R2-41).
 * - An underscore before the token counts as a boundary too: `_x_@name` closes the emphasis at the second underscore,
 *   and the text after it starts with `@name` (R2-41).
 * - Names or references written together (`@a@b`, `o/r#1@b`, `@o/r#1`) are one run, wrapped once: wrapping only the
 *   first would start the text after the code span with the next one, live (R2-41).
 * - A full issue, pull request, discussion or commit URL (`https://github.com/o/r/issues/45`, with or without the
 *   scheme, the host in any letter case) puts the same link in that repository's timeline as `o/r#45`: it is wrapped
 *   whole, up to the next blank (R3-66).
 */
const NAME = String.raw`@[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)?`;
const REF = String.raw`[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+#[0-9]+`;
const URL_REF = String.raw`(?:https?:\/\/|(?<![A-Za-z0-9.@\/-]))(?:www\.)?github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+\/(?:issues|pulls?|discussions|commits?)\/\S*`;
const LIVE_RUN = new RegExp(String.raw`(?:${URL_REF}|(?<![A-Za-z0-9])${NAME}|(?<![A-Za-z0-9./-])${REF})(?:${NAME}|${REF}|#[0-9]+)*`, "gi");
export const noMention = (s: string): string => s.replace(/`/g, "'").replace(/\\/g, "\\\\").replace(LIVE_RUN, "`$&`");
/** noMention for a table cell: a pipe cannot end the cell. Backslashes are escaped first, so none can undo that. */
export const noMentionCell = (s: string): string =>
  s.replace(/`/g, "'").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(LIVE_RUN, "`$&`");
const prText = (s: string): string => noMention(md(s));
const cell = (s: string): string => noMentionCell(md(s));

/**
 * The sticky PR receipt: `marker` first (default PR_RECEIPT_MARKER; `align audit --pr-receipt` passes its own), a
 * title line, the check table, commits, files (relative to the repository, PR_RECEIPT_FILES_MAX then "+N more"), models
 * by harness label, agent compute, external action counts, person sign-offs, the unresolved items in a `<details>`
 * block, and PR_RECEIPT_FOOTER last.
 */
export function renderPrReceipt(f: UpdateFacts, now: number, marker: string = PR_RECEIPT_MARKER): string {
  const L: string[] = [marker, `## Align receipt: ${prText(f.mission.title)}`, ""];
  const scope = [
    f.mission.git_branch ? `Branch ${prText(f.mission.git_branch)}` : null,
    f.mission.pr_number !== null ? `PR #${f.mission.pr_number}` : null,
    `Window ${utc(f.window.from)} to ${utc(f.window.to)}${now !== f.window.to ? ` (as of ${utc(now)})` : ""}`,
  ].filter(Boolean);
  L.push(`${scope.join(". ")}.`, "");
  if (f.not_recorded) L.push(`${prText(f.not_recorded)}.`, "");
  const v = verificationSentence(f);
  if (v) L.push(prText(v), "");

  if (f.checks.length) {
    L.push("| Check | Result | When (UTC) |", "| --- | --- | --- |");
    for (const ch of f.checks) L.push(`| ${cell(ch.label)} | ${ch.status} | ${utc(ch.at).replace(/ UTC$/, "")} |`);
  } else L.push("No test, build or lint runs were recorded.");
  L.push("");
  if (f.ui_check) L.push(prText(f.ui_check), "");

  L.push("**Commits**");
  if (f.commits.length) {
    for (const cm of f.commits) L.push(`- ${cm.sha7}${cm.subject ? ` ${prText(cm.subject)}` : ""}`);
    if (f.commits_total > f.commits.length) L.push(`- +${f.commits_total - f.commits.length} more`);
  } else L.push("- None recorded");
  L.push("");

  L.push(`**Files touched (${f.files_total})**`);
  if (f.files.length) {
    for (const file of f.files.slice(0, PR_RECEIPT_FILES_MAX)) L.push(`- ${prText(file.path)} (${plural(file.edits, "edit")})`);
    if (f.files_total > PR_RECEIPT_FILES_MAX) L.push(`- +${f.files_total - PR_RECEIPT_FILES_MAX} more`);
  } else L.push("- None recorded");
  L.push("");

  L.push("**Models**");
  if (f.models.length) for (const mo of f.models) L.push(`- ${prText(mo.harness)}: ${prText(mo.model)}, ${plural(mo.requests, "request")}`);
  else L.push("- None recorded");
  L.push("");

  L.push(prText(computeSentence(f)).replace(/^Agent compute:/, "**Agent compute:**"), "");
  const e = f.external_totals;
  L.push(`**External actions:** ${total(e.sent)} sent, ${total(e.drafted)} drafted, ${total(e.failed)} failed, ${total(e.pending)} waiting for approval`, "");

  L.push("**Human sign-off**");
  if (f.signoffs.length) for (const s of f.signoffs) L.push(`- ${prText(s.what)} (${s.method ? `${s.method}, ` : ""}${utc(s.at)})`);
  else L.push("- None recorded");
  L.push("");

  L.push("<details>", `<summary>Unresolved (${f.unresolved.length})</summary>`, "");
  if (f.unresolved.length) for (const u of f.unresolved) L.push(`- ${prText(u.text)}`);
  else L.push("- Nothing open");
  L.push("", "</details>", "", PR_RECEIPT_FOOTER);
  return `${L.join("\n")}\n`;
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));

/**
 * The Security and Ops review: `## Security and Ops Review: <title>`, then exactly three `###` sections
 * (Source-Verified, Agent-Reported (not checked by Align), Unresolved), and the same items as JSON
 * (`align.update.jira.v1`).
 */
export function renderJira(f: UpdateFacts, now: number): { markdown: string; json: JiraRubricV1 } {
  const sv: RubricItem[] = [];
  const v = f.verification;
  const vs = verificationSentence(f);
  if (vs) sv.push({ kind: "verification", text: vs.replace(/\.$/, ""), at: isoOrNull(v.at), evidence: f.check_evidence });
  if (v.tally) sv.push({ kind: "activity", text: v.tally, at: null, evidence: null });
  for (const ch of f.checks) {
    sv.push({ kind: "check", text: `${ch.label} ${ch.status}${ch.afterLastEdit ? " after the last code change" : " before the last code change"}`, at: iso(ch.at), evidence: null });
  }
  if (f.ui_check) sv.push({ kind: "ui_check", text: f.ui_check, at: null, evidence: null });
  for (const cm of f.commits) sv.push({ kind: "commit", text: `${cm.sha7}${cm.subject ? ` ${cm.subject}` : ""}`, at: iso(cm.at), evidence: `commit ${cm.sha7}` });
  // The lists stop at 20; the count of the rest, so the review never reads as the whole of a longer window.
  if (f.commits_total > f.commits.length) sv.push({ kind: "commits_more", text: `+${plural(f.commits_total - f.commits.length, "more commit")}`, at: null, evidence: null });
  if (f.files_total) {
    const shown = f.files.slice(0, PR_RECEIPT_FILES_MAX).map((x) => x.path);
    const more = f.files_total - shown.length;
    sv.push({ kind: "files", text: `${plural(f.files_total, "file")} edited: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`, at: null, evidence: null });
  }
  const sentLine = (kind: string, verb: string, l: ActionLine): RubricItem => ({
    kind, text: `${verb} ${lineNoun(l)} to ${l.target}${l.summary ? ` (${l.summary})` : ""}`, at: iso(l.at), evidence: l.url,
  });
  for (const l of f.external.sent) sv.push(sentLine("external_sent", "Sent", l));
  for (const l of f.external.drafted) sv.push(sentLine("external_drafted", "Drafted", l));
  for (const l of f.external.failed) sv.push(sentLine("external_failed", "Failed to send", l));
  for (const [kind, verb, list, counts] of [
    ["external_sent_more", "sent", f.external.sent, f.external_totals.sent],
    ["external_drafted_more", "drafted", f.external.drafted, f.external_totals.drafted],
    ["external_failed_more", "failed", f.external.failed, f.external_totals.failed],
  ] as const) {
    const more = total(counts) - list.length;
    if (more > 0) sv.push({ kind, text: `+${more} more ${verb}`, at: null, evidence: null });
  }
  for (const s of f.signoffs) sv.push({ kind: "signoff", text: `${s.what}${s.method ? ` (${s.method})` : ""}`, at: iso(s.at), evidence: null });
  if (f.models.length) sv.push({ kind: "models", text: f.models.map((mo) => `${mo.harness}: ${mo.model}, ${plural(mo.requests, "request")}`).join("; "), at: null, evidence: null });
  sv.push({ kind: "compute", text: computeSentence(f).replace(/\.$/, ""), at: null, evidence: null });

  const ar: RubricItem[] = f.agentReported.map((a) => ({ kind: a.kind, text: `${a.harness} ${a.kind === "goal" ? "goal" : "said"}: ${a.text}`, at: iso(a.at), evidence: null }));
  const un: RubricItem[] = f.unresolved.map((u) => ({ kind: u.kind, text: u.text, at: null, evidence: null }));

  const json: JiraRubricV1 = {
    schema: "align.update.jira.v1",
    generated_at: iso(now)!,
    mission: { id: f.mission.id, title: f.mission.title, branch: f.mission.git_branch, pr: f.mission.pr_number, ticket: f.mission.ticket_id },
    window: { from: iso(f.window.from)!, to: iso(f.window.to)! },
    ...(f.not_recorded ? { not_recorded: f.not_recorded } : {}),
    source_verified: sv,
    agent_reported: ar,
    unresolved: un,
  };

  const item = (r: RubricItem): string => `- ${md(r.text)}${r.at ? ` (${utc(Date.parse(r.at))})` : ""}`;
  const scope = [
    `Mission ${f.mission.id}`,
    f.mission.git_branch ? `Branch ${md(f.mission.git_branch)}` : null,
    f.mission.pr_number !== null ? `PR #${f.mission.pr_number}` : null,
    f.mission.ticket_id ? `Ticket ${md(f.mission.ticket_id)}` : null,
    `Window ${utc(f.window.from)} to ${utc(f.window.to)}`,
  ].filter(Boolean);
  const L: string[] = [
    `## Security and Ops Review: ${md(f.mission.title)}`, "", `${scope.join(". ")}.`, "",
    ...(f.not_recorded ? [`${md(f.not_recorded)}.`, ""] : []),
    "### Source-Verified", ...sv.map(item), "",
    "### Agent-Reported (not checked by Align)", ...(ar.length ? ar.map(item) : ["- Nothing reported"]), "",
    "### Unresolved", ...(un.length ? un.map(item) : ["- Nothing open"]),
  ];
  return { markdown: `${L.join("\n")}\n`, json };
}
