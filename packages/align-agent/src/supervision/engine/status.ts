import os from "node:os";
import { stmt } from "../db/open.ts";
// "What's going on" per workstream: the user's latest intent, a verification state computed only from exit statuses in
// the execution log, and a one-line narrative assembled from fixed templates (spans, verification, open questions,
// guardrail hits). No model calls and no agent prose.
import type { Db } from "../db/open.ts";
import { iso, MIN, type ResolvedWindow } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import { commandWords, sshHost, verifySegment } from "./commands.ts";
import { codeFileSql } from "./codefiles.ts";
import { BLOCKED_FRESH_MS, quietQuestion } from "./detectors.ts";

export type VerificationState = "verified" | "failing" | "stuck_loop" | "unverified" | "idle";

export interface LastCheck {
  command: string | null;
  status: "ok" | "error";
  exit_code: number | null;
  at: number;
  /** The span the check ran in: its outcome_tail is this check's output. */
  span_id?: string | null;
}

export interface Verification {
  state: VerificationState;
  last_check: LastCheck | null;
  last_edit_at: number | null;
  loop_reason: string | null;
}

/** Verification looks at code edits only (see codefiles.ts); a docs-only workstream is idle, not unverified. */
/** A waste span still open and active in the last 15 minutes counts as a live loop. */
export const STUCK_WINDOW_MS = 15 * MIN;

/**
 * Deterministic precedence: stuck_loop (live spin loop), failing (the most recent test/build/lint run exited non-zero),
 * idle (no edits), verified (a test/build/lint run exited 0 at or after the last edit), else unverified. A run counts
 * only with status ok (Claude's PostToolUse, or an exit code of 0); "unconfirmed" never verifies anything.
 */
export function verificationFor(db: Db, where: Where, win: ResolvedWindow, now: number): Verification {
  // Newest first, stopping at the first counted edit (an index range scan, not a MAX over every edit).
  // A set filter (Where.set) sorts the set's own rows (+ts keeps SQLite from walking a global ts index instead).
  const ts = where.set ? "+ts" : "ts";
  const lastEdit =
    (
      stmt(db, `SELECT ts FROM exec_events WHERE ${where.sql} AND kind = 'file_edit' AND ts >= ? AND ts < ? AND status IN ('ok','unconfirmed') AND ${codeFileSql()} ORDER BY ${ts} DESC LIMIT 1`)
        .get(...where.args, win.from, win.to) as { ts: number } | undefined
    )?.ts ?? null;
  const check = stmt(db,
      `SELECT ts, status, exit_code, cmd_prefix, target, span_id FROM exec_events WHERE ${where.sql} AND is_verify = 1 AND status IN ('ok','error') AND ts >= ? AND ts < ?
       ORDER BY ${ts} DESC, event_id DESC LIMIT 1`,
    )
    .get(...where.args, win.from, win.to) as { ts: number; status: "ok" | "error"; exit_code: number | null; cmd_prefix: string | null; target: string | null; span_id: string | null } | undefined;
  const loop = stmt(db, `SELECT waste_reason FROM exec_spans WHERE ${where.sql} AND is_waste = 1 AND is_open = 1 AND ended_at >= ? ORDER BY ended_at DESC LIMIT 1`)
    .get(...where.args, now - STUCK_WINDOW_MS) as { waste_reason: string | null } | undefined;
  const label = check ? checkLabel(check.target) : null;
  const last_check: LastCheck | null = check ? { command: label ?? check.cmd_prefix, status: check.status, exit_code: check.exit_code, at: check.ts, span_id: check.span_id } : null;
  let state: VerificationState;
  if (loop) state = "stuck_loop";
  else if (check?.status === "error") state = "failing";
  else if (lastEdit == null) state = "idle";
  else if (check && check.status === "ok" && check.ts >= lastEdit) state = "verified";
  else state = "unverified";
  return { state, last_check, last_edit_at: lastEdit, loop_reason: loop?.waste_reason ?? null };
}

/**
 * Name a check by the segment that verified (e.g. "pytest" in "python3 -m venv .venv && pytest"), not the first one.
 * Over ssh, the remote check and its host: "sha256sum -c on gatech-amd", never "ssh -n".
 */
export function checkLabel(cmd: string | null, depth = 0): string | null {
  const seg = verifySegment(cmd);
  const words = seg ? commandWords(seg) : [];
  if (!words.length) return null;
  if (words[0] === "ssh") {
    const h = sshHost(words);
    const inner = depth < 2 && h && h.next < words.length ? checkLabel(words.slice(h.next).join(" "), depth + 1) : null;
    return inner ? (h ? `${inner} on ${h.host}` : inner) : h ? `ssh ${h.host}` : "ssh";
  }
  return words.slice(0, words[1] === "run" ? 3 : 2).filter((w) => !w.startsWith("-")).join(" ");
}

export interface Intent {
  text: string;
  at: number;
  session_id: string;
  goal: string | null;
}

/** A per-group filter over tables that carry workstream_id (and the grouping column). */
export interface Where {
  sql: string;
  args: (string | number | null)[];
  /**
   * The filter names a set of groups through IN lists (a mission's sessions and workstreams). verificationFor then
   * finds the newest matching row by sorting the set's rows, read through an index on the set, instead of walking an
   * index on ts until a row of the set turns up, which reads every row in the window when the set has none.
   */
  set?: boolean;
}

/** The latest user prompt among the group's sessions active in the window. */
export function intentFor(db: Db, where: Where, win: ResolvedWindow): Intent | null {
  const r = stmt(db,
      `SELECT session_id, latest_user_prompt AS text, latest_user_prompt_at AS at, session_goal AS goal FROM sessions
       WHERE ${where.sql} AND latest_user_prompt IS NOT NULL AND last_active_at >= ? ORDER BY latest_user_prompt_at DESC LIMIT 1`,
    )
    .get(...where.args, win.from) as Intent | undefined;
  return r ?? null;
}

export interface NarrativeFacts {
  live_sessions: number;
  spans: number;
  commands: number;
  commands_failed: number;
  files_edited: number;
  last_activity_at: number | null;
  open_questions: number;
  guardrail_hits: number;
  guardrail_blocked: number;
}

/** Facts for the narrative, all from exec_spans, escalations and guardrail_hits of the group's sessions. */
export function narrativeFacts(db: Db, where: Where, win: ResolvedWindow, files_edited: number, live_sessions: number, now = win.to): NarrativeFacts {
  const s = stmt(db, `SELECT COUNT(*) AS n, SUM(commands_run) AS c, SUM(commands_failed) AS f, MAX(ended_at) AS last FROM exec_spans WHERE ${where.sql} AND ended_at >= ? AND started_at < ?`)
    .get(...where.args, win.from, win.to) as { n: number; c: number | null; f: number | null; last: number | null };
  const inGroup = `session_id IN (SELECT session_id FROM sessions WHERE ${where.sql})`;
  const quiet = quietQuestion(now);
  const asked = (stmt(db, `SELECT COUNT(*) AS n FROM escalations WHERE status = 'open' AND kind <> 'owner_question' AND NOT ${quiet.sql} AND ${inGroup}`).get(...quiet.args, ...where.args) as { n: number }).n;
  // Blocked Claude Code sessions that say what they need count as questions too (see blockedSessions).
  const blocked = (stmt(db,
      `SELECT COUNT(*) AS n FROM agent_blocked WHERE ask_kind IN ('needs_input','question') AND seen_at >= ? AND ${inGroup}
         AND session_id NOT IN (SELECT session_id FROM escalations WHERE status = 'open' AND kind <> 'owner_question')`,
    ).get(now - BLOCKED_FRESH_MS, ...where.args) as { n: number }).n;
  const q = asked + blocked;
  const g = stmt(db, `SELECT COUNT(*) AS n, SUM(decision = 'blocked') AS b FROM guardrail_hits WHERE ts >= ? AND ts < ? AND ${inGroup}`)
    .get(win.from, win.to, ...where.args) as { n: number; b: number | null };
  return {
    live_sessions, spans: s.n, commands: s.c ?? 0, commands_failed: s.f ?? 0, files_edited, last_activity_at: s.last,
    open_questions: q, guardrail_hits: g.n, guardrail_blocked: g.b ?? 0,
  };
}

const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`;

export function ago(ms: number | null, now: number): string {
  if (ms == null) return "unknown";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

/** A command name for prose: no quotes, angle brackets or newlines, at most 40 characters. */
function cmdLabel(c: string | null): string {
  const t = (c ?? "a check").replace(/["'`<>\r\n]/g, "").trim();
  return t.length > 40 ? t.slice(0, 37) + "..." : t || "a check";
}

const LABEL: Record<VerificationState, string> = { verified: "Verified", failing: "Failing", stuck_loop: "Stuck in a loop", unverified: "Unverified", idle: "Idle" };

/** One deterministic line: state, work done, the check that decides the state, then anything waiting on the human. */
export function narrative(v: Verification, f: NarrativeFacts, now: number): string {
  const work: string[] = [];
  if (f.live_sessions) work.push(plural(f.live_sessions, "live session"));
  if (f.files_edited) work.push(`${plural(f.files_edited, "file")} edited`);
  if (f.commands) work.push(`${plural(f.commands, "command")}${f.commands_failed ? ` (${f.commands_failed} failed)` : ""}`);
  const spanClause = f.spans ? ` in ${plural(f.spans, "work span")}, last ${ago(f.last_activity_at, now)}` : "";
  const lc = v.last_check;
  let check: string;
  switch (v.state) {
    case "verified":
      check = `${cmdLabel(lc!.command)} passed ${ago(lc!.at, now)}, after the last edit`;
      break;
    case "failing":
      check = `${cmdLabel(lc!.command)} failed${lc!.exit_code != null ? ` (exit ${lc!.exit_code})` : ""} ${ago(lc!.at, now)}`;
      break;
    case "stuck_loop":
      check = `repeating: ${(v.loop_reason ?? "the same failing step").replace(/[<>\r\n]/g, "").slice(0, 80)}`;
      break;
    case "unverified":
      check = lc ? `edited ${ago(v.last_edit_at, now)}, after the last check (${cmdLabel(lc.command)} ${lc.status === "ok" ? "passed" : "failed"} ${ago(lc.at, now)})` : "no test, build or lint run after the edits";
      break;
    default:
      check = lc ? `no code edits; last check ${cmdLabel(lc.command)} ${lc.status === "ok" ? "passed" : "failed"} ${ago(lc.at, now)}` : "no code edits";
  }
  const tail: string[] = [];
  if (f.open_questions) tail.push(`${plural(f.open_questions, "question")} waiting for you`);
  if (f.guardrail_hits) tail.push(`guardrails hit ${f.guardrail_hits}x${f.guardrail_blocked ? ` (${f.guardrail_blocked} blocked)` : ""}`);
  const head = work.length ? work.join(", ") + spanClause + "; " : spanClause ? spanClause.trim() + "; " : "";
  return `${LABEL[v.state]}: ${head}${check}${tail.length ? "; " + tail.join("; ") : ""}.`;
}

export function checkOutcomeTail(db: Db, spanId: string): string | null {
  const row = stmt(db, "SELECT outcome_tail FROM exec_spans WHERE span_id = ?").get(spanId) as { outcome_tail: string | null } | undefined;
  return row?.outcome_tail ?? null;
}

/**
 * Latest outcome evidence in the group: the newest commit, or else the output of the check that decided the
 * verification state (from that check's own span, so a passing check never shows an older failure's output).
 */
export function latestOutcome(db: Db, where: Where, win: ResolvedWindow, check?: LastCheck | null): { tail: string | null; commit: { sha: string; subject: string } | null } {
  const r = stmt(
    db,
    `SELECT git_milestones_json, milestone_at FROM exec_spans WHERE ${where.sql} AND ended_at >= ? AND started_at < ?
       AND git_milestones_json IS NOT NULL ORDER BY ended_at DESC LIMIT 1`,
  ).get(...where.args, win.from, win.to) as { git_milestones_json: string | null; milestone_at: number | null } | undefined;
  const ms = r?.git_milestones_json ? (JSON.parse(r.git_milestones_json) as { sha: string; subject: string }[]) : [];
  const tail = check?.span_id ? checkOutcomeTail(db, check.span_id) : null;
  // Whichever came last: a check after the newest commit speaks for the current state.
  const commit = ms.length && !(tail && check && check.at > (r?.milestone_at ?? 0)) ? ms[ms.length - 1] : null;
  return { tail, commit };
}

const plain = (t: string, n: number) => {
  const x = t.replace(/[<>\r\n]/g, " ").replace(/\s+/g, " ").trim();
  return x.length > n ? x.slice(0, n - 3) + "..." : x;
};

/**
 * Level 3 projection: where this group is heading if nobody intervenes, in a few words. Order: waiting on a human,
 * stuck, running something now, failing, then verified / unverified / idle.
 */
export function projection(db: Db, where: Where, v: Verification, f: NarrativeFacts, now: number): string {
  if (f.open_questions) return `waiting on your answer to ${plural(f.open_questions, "question")}`;
  if (v.state === "stuck_loop") return `stuck: ${plain(v.loop_reason ?? "repeating the same failing step", 70)}`;
  const running = stmt(
    db,
    `SELECT o.ts, e.cmd_prefix, e.tool_name FROM open_calls o JOIN exec_events e ON e.event_id = o.event_id
     WHERE o.ts >= ? AND o.session_id IN (SELECT session_id FROM sessions WHERE ${where.sql}) ORDER BY o.ts LIMIT 1`,
  ).get(now - 30 * MIN, ...where.args) as { ts: number; cmd_prefix: string | null; tool_name: string | null } | undefined;
  if (running) return `running ${plain(running.cmd_prefix ?? running.tool_name ?? "a tool", 40)} for ${ago(running.ts, now).replace(" ago", "")}`;
  const quiet = f.last_activity_at == null || now - f.last_activity_at > 10 * MIN;
  if (v.state === "failing") return `${quiet ? "stopped" : "working"} with ${cmdLabel(v.last_check?.command ?? null)} failing`;
  if (v.state === "verified") return `verified after ${cmdLabel(v.last_check?.command ?? null)}${quiet ? "; idle" : "; still working"}`;
  if (v.state === "unverified") {
    const since = v.last_check?.at ?? 0;
    const n = (stmt(
      db,
      `SELECT COUNT(*) AS n FROM exec_events WHERE ${where.sql} AND kind = 'file_edit' AND ts > ? AND status IN ('ok','unconfirmed') AND ${codeFileSql()}`,
    ).get(...where.args, since) as { n: number }).n;
    return quiet ? `idle with ${plural(n, "unverified code edit")}` : `editing; ${plural(n, "code edit")} not yet checked`;
  }
  return quiet ? "idle" : "active, no code edits";
}

/** The JSON fields added to each group in align_brief. */
/** Home-directory paths shown as ~ (shorter, and no user name in the brief). */
export function tildePaths(text: string, home = os.homedir()): string {
  return home && home !== "/" ? text.split(home + "/").join("~/") : text;
}

export function statusFields(db: Db, where: Where, win: ResolvedWindow, now: number, files_edited: number, live_sessions: number) {
  const v = verificationFor(db, where, win, now);
  const intent = intentFor(db, where, win);
  const facts = narrativeFacts(db, where, win, files_edited, live_sessions, now);
  const out = latestOutcome(db, where, win, v.last_check);
  let line = narrative(v, facts, now);
  // Fold the newest outcome into the narrative: the check's own words, or the commit that landed.
  if (out.commit) line = line.replace(/\.$/, `; committed ${out.commit.sha.slice(0, 7)} "${plain(out.commit.subject, 60)}".`);
  else if (out.tail) line = line.replace(/\.$/, `; latest check output: "${plain(out.tail, 80)}".`);
  const pivot = intent ? untrusted("user_prompt", tildePaths(intent.text)) : null;
  return {
    narrative: line,
    projection: projection(db, where, v, facts, now),
    session_goal: intent?.goal && intent.goal !== intent.text ? untrusted("user_prompt", tildePaths(intent.goal)) : intent?.goal ? pivot : null,
    latest_pivot: intent?.goal && intent.goal === intent.text ? null : pivot,
    ...(intent ? { pivot_at: iso(intent.at), intent_session: intent.session_id } : {}),
    verification_state: v.state,
    verification: {
      last_check: v.last_check ? { command: v.last_check.command ? untrusted("exec_log", v.last_check.command) : null, status: v.last_check.status, exit_code: v.last_check.exit_code, at: iso(v.last_check.at) } : null,
      last_edit_at: iso(v.last_edit_at),
    },
  };
}

/** One stall in a few words, the same in the brief, `align lane list` and `align mission show`. */
export function stallText(d: Record<string, unknown>): string {
  const tool = typeof d.oldest_tool === "string" && d.oldest_tool ? d.oldest_tool.slice(0, 60) : "tool";
  if (d.reason === "tool_call_open") return `tool call open ${d.minutes}m (${tool})`;
  if (d.reason === "busy_without_events") return `busy but silent ${d.minutes}m`;
  return `interrupt undelivered ${d.minutes}m`;
}
