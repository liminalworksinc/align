import os from "node:os";
import { readStmt, stmt } from "../db/open.ts";
// "What's going on" per workstream: the user's latest intent, a verification state computed only from exit statuses in
// the execution log, and a one-line narrative assembled from fixed templates (spans, verification, open questions,
// guardrail hits). No model calls and no agent prose.
import type { Db } from "../db/open.ts";
import { DAY, iso, MIN, type ResolvedWindow } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import path from "node:path";
import { CHECK_KINDS, covers, KIND_WORDS, kindOf, ranNoTests, scopeOf, STYLE_ONLY, type CheckKind, type CheckScope } from "./check-words.ts";
import { checkParts, describesOnly, type CheckPart } from "./commands.ts";
import { codeFileSql } from "./codefiles.ts";
import { BLOCKED_FRESH_MS, limitedSessions, quietQuestion } from "./detectors.ts";
import { PENDING_TTL_MS } from "./mc-thresholds.ts";
import { checkoutGone, checksByCheckout, followed, outsideFolder } from "./places.ts";
import { runsCheckCommand } from "./verify-gate.ts";
import { resolveRepo } from "../workstream.ts";

/**
 * `check_passed` says only what happened: a test, build or type check that counts (below) exited 0 at or after the last
 * code edit, and no failed check is still open. It says nothing about how much that run covered, so no state, label or
 * sentence calls the work verified (LIM-2597).
 */
export type VerificationState = "check_passed" | "failing" | "stuck_loop" | "unverified" | "idle";

export interface LastCheck {
  command: string | null;
  status: "ok" | "error";
  exit_code: number | null;
  at: number;
  /** The span the check ran in: its outcome_tail is the output of the newest check in it. */
  span_id?: string | null;
  event_id?: number;
  kind?: CheckKind;
  /** It ran in a folder outside every repository, so it says nothing about the project. */
  outside?: true;
}

/**
 * A check that proves nothing: its result never reached Align (still running, cut off, or run where its exit status is
 * not reported), or it finished and ran no test, or it exited 0 while its output reports failures.
 */
export interface OpenCheck {
  command: string | null;
  at: number;
  why: "no_result" | "no_tests" | "failures_in_output";
}

/** `since`: the last pass that answered this check before it failed; every run of `text` after that failed too. */
export type Failure = LastCheck & { text: string | null; since: number };

export interface Verification {
  state: VerificationState;
  /** The run that decides the state. With no code edit, or when nothing decides it, the newest finished run that counts. */
  last_check: LastCheck | null;
  last_edit_at: number | null;
  loop_reason: string | null;
  /** The newest check since the last edit that proves nothing, unless the same check finished after it. */
  open_check: OpenCheck | null;
  /**
   * What to show beside that run, failures first: passes since the last edit that do not decide the state (a linter, not
   * the one that failed), and other checks that failed and nothing answered, where the person chose the check command or
   * the check ran in a folder outside the project.
   */
  beside: LastCheck[];
  /** Failed checks that no pass answered since (check-words.ts covers), newest first, of every checkout. */
  failures: Failure[];
  /** The check command the person chose for the mission, when it decides what counts here. */
  chosen: string | null;
  /** Set when the group worked in several checkouts, or only in another one than its own: this reading is the one that needs the person most. */
  checkouts: Checkouts | null;
  /** Everything the group did was in checkouts that were removed, landed or dropped since. */
  over: boolean;
}

export interface Checkouts {
  counts: Partial<Record<VerificationState, number>>;
  /** The checkout this reading is about: its folder's name and branch. */
  folder: string | null;
  branch: string | null;
  /** The newest finished check in one of the others, when this one has none. */
  other_check: (LastCheck & { in: string | null }) | null;
}

/** Verification looks at code edits only (see codefiles.ts); a docs-only workstream is idle, not unverified. */
/** A waste span still open and active in the last 15 minutes counts as a live loop. */
export const STUCK_WINDOW_MS = 15 * MIN;
/** The state is read from at least this much of the record, so a short window never hides a failure nobody answered. */
const LOOK_BACK_MS = DAY;

/** The states a person should look at first come first. */
const NEEDS_FIRST: readonly VerificationState[] = ["failing", "stuck_loop", "unverified", "check_passed", "idle"];
/** Checkouts one reading tells apart, the newest first; a group with more leaves out the rest. */
const CHECKOUTS_MAX = 60;

/** The newest of the runs with one text, one result and one folder: an agent repeats few commands many times. */
interface CheckRow {
  event_id: number;
  ts: number;
  status: "ok" | "error" | "started" | "unconfirmed" | "denied";
  exit_code: number | null;
  cmd_prefix: string | null;
  target: string | null;
  span_id: string | null;
  session_id: string;
  call_id: string | null;
  workstream_id: string;
  repo_root: string | null;
  check_dirs: string | null;
  error_summary: string | null;
  verify_tail: string | null;
}

/** A checkout a group worked in, and what the log holds about it. Work outside git is told apart by its workstream. */
interface Place {
  /** Its top folder. */
  root: string | null;
  /** The group's sessions sit there; false for one they only reached into (engine/places.ts). */
  own: boolean;
  /** The group's workstreams there, the newest first. */
  workstreams: string[];
  checks: (CheckRow & CheckText)[];
  last_edit_at: number | null;
  loop_reason: string | null;
}

const checksWhere = (sql: string): string =>
  `SELECT MAX(ts) AS ts, event_id, status, exit_code, cmd_prefix, target, span_id, session_id, call_id, workstream_id, repo_root, check_dirs,
     CASE WHEN status <> 'ok' THEN error_summary END AS error_summary, CASE WHEN status <> 'ok' THEN verify_tail END AS verify_tail
   FROM exec_events WHERE ${sql} AND is_verify = 1 AND ts >= ? AND ts < ? GROUP BY workstream_id, repo_root, check_dirs, target, status`;
const EDITED = `kind = 'file_edit' AND ts >= ? AND ts < ? AND status IN ('ok','unconfirmed')`;

/** The group's rows in one workstream. */
const inWorkstream = (where: Where, workstream_id: string): Where =>
  where.workstreams ? { sql: "workstream_id = ?", args: [workstream_id] } : { sql: `workstream_id = ? AND (${where.sql})`, args: [workstream_id, ...where.args] };

/** Every checkout the group worked in from `from` to `to`, read by ranges of an index: this runs where hooks are answered. */
function placesOf(db: Db, where: Where, from: number, to: number, now: number): Place[] {
  const places = new Map<string, Place>();
  /** `root` is the group's own, `other` a checkout it reached into. */
  const place = (root: string | null, workstream_id: string, other: string | null = null): Place | undefined => {
    const key = other ?? root ?? `\n${workstream_id}`;
    let p = places.get(key);
    if (!p && places.size < CHECKOUTS_MAX) places.set(key, p = { root: other ?? root, own: false, workstreams: [], checks: [], last_edit_at: null, loop_reason: null });
    if (p && other === null) p.own = true;
    return p;
  };
  const edited = (p: Place | undefined, ts: number | null | undefined): void => {
    if (p && ts != null) p.last_edit_at = Math.max(p.last_edit_at ?? 0, ts);
  };
  const add = (rows: CheckRow[], only?: string): void => {
    for (const r of rows) for (const [checkout, text] of checkTexts(r)) if (only === undefined || only === checkout) place(r.repo_root, r.workstream_id, checkout || null)?.checks.push({ ...r, ...text });
  };

  const folders = foldersOf(db, where, from);
  const own = new Set(folders.map((f) => f.workstream_id));
  for (const { repo_root, workstream_id } of folders) {
    const p = place(repo_root, workstream_id);
    if (!p) continue;
    p.workstreams.push(workstream_id);
    const here = inWorkstream(where, workstream_id);
    // Newest first, stopping at the first counted edit.
    edited(p, (readStmt(db, "exec_events", `SELECT ts FROM exec_events WHERE ${here.sql} AND repo_root IS ? AND checkout IS NULL AND ${EDITED} AND ${codeFileSql()} ORDER BY ts DESC LIMIT 1`)
      .get(...here.args, repo_root, from, to) as { ts: number } | undefined)?.ts);
  }
  // A record without spans (a check with no other work) is read as one.
  for (const here of folders.length ? [...own].map((ws) => inWorkstream(where, ws)) : [where]) {
    add(readStmt(db, "exec_events", checksWhere(here.sql)).all(...here.args, from, to) as unknown as CheckRow[]);
    for (const e of readStmt(db, "exec_events", `SELECT checkout, workstream_id, MAX(ts) AS ts FROM exec_events WHERE ${here.sql} AND checkout IS NOT NULL AND ${EDITED} GROUP BY checkout`)
      .all(...here.args, from, to) as { checkout: string; workstream_id: string; ts: number }[]) edited(place(null, e.workstream_id, e.checkout), e.ts);
    if (!folders.length) {
      for (const e of readStmt(db, "exec_events", `SELECT repo_root, workstream_id, MAX(ts) AS ts FROM exec_events WHERE ${here.sql} AND checkout IS NULL AND ${EDITED} AND ${codeFileSql()} GROUP BY repo_root, workstream_id`)
        .all(...here.args, from, to) as { repo_root: string | null; workstream_id: string; ts: number }[]) edited(place(e.repo_root, e.workstream_id), e.ts);
    }
  }
  // What sessions of other workstreams did in these checkouts.
  if (where.workstreams) {
    for (const p of [...places.values()]) {
      if (p.root === null || !readStmt(db, "exec_events", "SELECT 1 FROM exec_events WHERE checkout = ? AND ts >= ? LIMIT 1").get(p.root, from)) continue;
      add((readStmt(db, "exec_events", checksWhere("checkout = ?")).all(p.root, from, to) as unknown as CheckRow[]).filter((r) => !own.has(r.workstream_id)), p.root);
      edited(p, (readStmt(db, "exec_events", `SELECT MAX(ts) AS ts FROM exec_events WHERE checkout = ? AND ${EDITED}`).get(p.root, from, to) as { ts: number | null }).ts);
    }
  }
  for (const l of stmt(db, `SELECT repo_root, workstream_id, waste_reason FROM exec_spans WHERE is_waste = 1 AND ended_at >= ? AND is_open = 1 AND ${where.sql} ORDER BY ended_at DESC`)
    .all(now - STUCK_WINDOW_MS, ...where.args) as { repo_root: string | null; workstream_id: string; waste_reason: string | null }[]) {
    const p = place(l.repo_root, l.workstream_id);
    if (p) p.loop_reason ??= l.waste_reason;
  }
  return [...places.values()];
}

/** The folders of one workstream, and the last work in each, by steps through the index spans_ws_repo: a month can hold tens of thousands of spans. */
const FOLDER_STEPS = `WITH RECURSIVE f(root) AS (
    SELECT MIN(repo_root) FROM exec_spans WHERE workstream_id = ?1
    UNION ALL SELECT (SELECT MIN(repo_root) FROM exec_spans WHERE workstream_id = ?1 AND repo_root > root) FROM f WHERE root IS NOT NULL)
  SELECT root AS repo_root, ?1 AS workstream_id, (SELECT MAX(ended_at) FROM exec_spans WHERE workstream_id = ?1 AND repo_root IS root) AS last FROM f`;

/** The folders the group's sessions worked from, with the workstreams of each, the newest first. */
function foldersOf(db: Db, where: Where, from: number): { repo_root: string | null; workstream_id: string }[] {
  type Row = { repo_root: string | null; workstream_id: string; last: number | null };
  return where.workstreams
    ? where.workstreams.flatMap((ws) => stmt(db, FOLDER_STEPS).all(ws) as unknown as Row[]).filter((r) => r.last !== null && r.last >= from).sort((a, b) => b.last! - a.last!)
    // "+" keeps SQLite from walking all of that index, older work too, to have the rows in groups.
    : stmt(db, `SELECT repo_root, workstream_id, MAX(ended_at) AS last FROM exec_spans WHERE ${where.sql} AND ended_at >= ? GROUP BY +repo_root, workstream_id ORDER BY last DESC LIMIT ${CHECKOUTS_MAX * 4}`)
      .all(...where.args, from) as unknown as Row[];
}

/**
 * The state of a group, from the checks and edits in the log. Every checkout is judged by the runs made in it, because
 * a pass in one folder says nothing about another; with several, the answer is the one that needs the person most.
 */
export function verificationFor(db: Db, where: Where, win: ResolvedWindow, now: number): Verification {
  const from = Math.min(win.from, now - LOOK_BACK_MS);
  const chosen = chosenCommands(db, where);
  const each = placesOf(db, where, from, win.to, now)
    .map((p) => ({ p, v: stateOf(db, p, chosen.length ? chosenIn(db, where, p, from, chosen) : [], now) }))
    // A folder with neither edits nor checks (a session that only read files) has no state to count.
    .filter(({ v }) => v.last_edit_at !== null || v.last_check || v.open_check || v.loop_reason);
  const newest = (vs: Verification[]): LastCheck | null => vs.map((v) => v.last_check).filter((c) => c !== null).sort((a, b) => b.at - a.at)[0] ?? null;
  const at = (v: Verification): number => Math.max(v.last_check?.at ?? 0, v.last_edit_at ?? 0);
  const there = each.filter(({ p, v }) => !ended(db, p, at(v), now)).sort((a, b) => NEEDS_FIRST.indexOf(a.v.state) - NEEDS_FIRST.indexOf(b.v.state) || at(b.v) - at(a.v));
  if (!there.length) {
    return { state: "idle", last_check: newest(each.map((e) => e.v)), last_edit_at: null, loop_reason: null, open_check: null, beside: [], failures: [], chosen: chosen[0] ?? null, checkouts: null, over: each.length > 0 };
  }
  const { p, v } = there[0];
  if (there.length === 1 && p.own) return v;
  const counts: Checkouts["counts"] = {};
  for (const e of there) counts[e.v.state] = (counts[e.v.state] ?? 0) + 1;
  const other = v.last_check ? null : newest(there.slice(1).map((e) => e.v));
  const its = other && there.find((e) => e.v.last_check === other)!.p;
  return {
    ...v, failures: there.flatMap((e) => e.v.failures).sort((a, b) => b.at - a.at),
    checkouts: { counts, folder: p.root ? path.basename(p.root) : null, branch: branchOf(db, p, now), other_check: other && its ? { ...other, in: branchOf(db, its, now) ?? (its.root && path.basename(its.root)) } : null },
  };
}

function branchOf(db: Db, p: Place, now: number): string | null {
  if (!p.workstreams.length) return p.root && resolveRepo(p.root, now).git_branch;
  return (stmt(db, "SELECT git_branch FROM exec_spans WHERE workstream_id = ? AND repo_root IS ? ORDER BY ended_at DESC LIMIT 1").get(p.workstreams[0], p.root) as { git_branch: string | null } | undefined)?.git_branch ?? null;
}

/** Whether a checkout is out of use: removed, or a lane that landed or was dropped after the last work in it (`at`). */
function ended(db: Db, p: Place, at: number, now: number): boolean {
  if (p.root === null || checkoutGone(p.root, now)) return p.root !== null;
  try {
    return !!stmt(db, "SELECT 1 FROM lanes WHERE worktree_path = ? AND status IN ('landed','abandoned') AND updated_at >= ? LIMIT 1").get(p.root, at);
  } catch {
    return false; // a store from before lanes
  }
}

const CHOSEN = "SELECT DISTINCT verify_cmd FROM missions WHERE verify_cmd IS NOT NULL AND verify_cmd_set_by IN ('human_cli','human_ui','human_remote') AND mission_id";
const commandsOf = (db: Db, sql: string, args: Where["args"]): string[] => (stmt(db, `${CHOSEN} ${sql}`).all(...args) as { verify_cmd: string }[]).map((r) => r.verify_cmd);

/** The check commands people chose for the missions of the group's sessions. */
function chosenCommands(db: Db, where: Where): string[] {
  return where.mission_id ? commandsOf(db, "= ?", [where.mission_id]) : commandsOf(db, `IN (SELECT mission_id FROM sessions WHERE ${where.sql})`, where.args);
}

/** Those among `all` that were chosen for the sessions that worked in this checkout. */
function chosenIn(db: Db, where: Where, p: Place, from: number, all: string[]): string[] {
  if (where.mission_id || (p.own && !p.workstreams.length)) return all;
  const worked = (sessions: string, ...args: Where["args"]): string[] => commandsOf(db, `IN (SELECT mission_id FROM sessions WHERE (${where.sql}) AND session_id IN (${sessions}))`, [...where.args, ...args]);
  return p.own ? [...new Set(p.workstreams.flatMap((ws) => worked("SELECT session_id FROM exec_spans WHERE workstream_id = ? AND repo_root IS ? AND ended_at >= ?", ws, p.root, from)))]
    : worked("SELECT session_id FROM exec_events WHERE checkout = ? AND ts >= ?", p.root, from);
}

/** What a command line checks in one checkout, from its text (parsed once per text and folder). */
interface CheckText {
  scopes: CheckScope[];
  /** The most telling of its checks; `check` for a mission's own command that names no known checker. */
  kind: CheckKind;
  label: string | null;
  /** The folders below the checkout its checks ran in; null is the top. */
  dirs: (string | null)[];
  /** It names a checker that checked nothing (`pytest --version`). */
  nothing: boolean;
  /** Every folder of the line was followed, and all its checks ran in this checkout. */
  here: boolean;
  /** The folder of a check that ran in no repository. */
  outside: string | null;
}

const CHECK_TEXTS = new Map<string, [checkout: string, text: CheckText][]>();
const CHECK_TEXTS_MAX = 5_000;

/** The checks of a stored line by the checkout they ran in, "" for the row's own. */
export function checkTexts(r: Pick<CheckRow, "target" | "cmd_prefix" | "repo_root" | "check_dirs">): [checkout: string, text: CheckText][] {
  const dirs = r.check_dirs ?? null;
  const key = `${dirs ?? r.repo_root ?? ""}\n${r.target ?? ""}`;
  let texts = CHECK_TEXTS.get(key);
  if (!texts) {
    texts = [...checksByCheckout(r.target, r.repo_root, dirs)].map(([checkout, parts]) => {
      const kinds = parts.map((p) => kindOf(p.words));
      return [checkout, {
        scopes: parts.map((p) => scopeOf(p.words, p)), kind: CHECK_KINDS.find((k) => kinds.includes(k)) ?? "check", label: partsLabel(parts, outsideFolder(dirs)) ?? r.cmd_prefix,
        dirs: parts.map((p) => p.dir), nothing: !parts.length && describesOnly(r.target), here: followed(dirs, checkout), outside: outsideFolder(dirs),
      }];
    });
    if (CHECK_TEXTS.size >= CHECK_TEXTS_MAX) CHECK_TEXTS.clear();
    CHECK_TEXTS.set(key, texts);
  }
  return texts;
}

/** A finished run and what it checked. */
interface CheckRun extends LastCheck {
  text: string | null;
  scopes: CheckScope[];
}
const BESIDE_MAX = 3;

/** Whether one of `runs` stands for this one: the same command in the same place, or each of its checks is covered by a check of theirs. */
function answeredBy(run: Pick<CheckRun, "text" | "scopes">, runs: readonly CheckRun[]): boolean {
  if (!run.scopes.length) return runs.some((r) => r.text === run.text);
  return run.scopes.every((s) => runs.some((r) => r.scopes.some((p) => covers(p, s))));
}

/**
 * One checkout. Order: stuck_loop (a loop going on now), failing (a failed check that nothing answered), idle (no code
 * edits), check_passed (a run that counts exited 0 at or after the last edit), else unverified.
 *   - Only status ok is a pass; "unconfirmed" never is, and a run that ran no tests is neither a pass nor a failure.
 *   - A linter or formatter never counts as passed.
 *   - A failure is answered by a later pass of the same command, of one that covers as much, or of the chosen one.
 *   - When a person chose the mission's check command, only its runs decide; the others are shown beside them.
 *   - A run in a folder outside every repository (a scratch copy) decides nothing about a checkout.
 */
function stateOf(db: Db, p: Place, chosen: readonly string[], now: number): Verification {
  const { last_edit_at, loop_reason } = p;
  const failures: CheckRun[] = [];
  const passes: CheckRun[] = [];
  const finished: CheckRun[] = [];
  const beside: CheckRun[] = [];
  let pass: CheckRun | undefined;
  let failure: CheckRun | undefined;
  let open: OpenCheck | null = null;
  for (const r of p.checks.sort((a, b) => b.ts - a.ts || b.event_id - a.event_id)) {
    if (r.nothing || r.status === "denied") continue;
    const outside = p.root === null ? null : r.outside;
    if (outside && checkoutGone(outside, now)) continue;
    const run: CheckRun = { command: r.label, status: r.status === "error" ? "error" : "ok", exit_code: r.exit_code, at: r.ts, span_id: r.span_id, event_id: r.event_id, kind: r.kind, ...(outside ? { outside: true as const } : {}), text: r.target, scopes: r.scopes };
    const sinceEdit = last_edit_at === null || r.ts >= last_edit_at;
    const why = provesNothing(r);
    if (why) {
      if (!open && sinceEdit && !answeredBy(run, finished) && !endedElsewhere(db, r)) open = { command: r.label, at: r.ts, why };
      continue;
    }
    finished.push(run);
    const its = chosen.find((c) => runsCheckCommand(c, r.target, p.root ?? r.repo_root, r.here));
    const counts = !outside && (!chosen.length || its !== undefined);
    if (r.status === "error") {
      if (answeredBy(run, passes)) continue;
      if (!outside) failures.push(run);
      if (counts) failure ??= run;
      else beside.push(run);
      continue;
    }
    if (counts && (its !== undefined || !STYLE_ONLY.has(r.kind))) pass ??= run;
    if (its === undefined && sinceEdit) beside.push(run);
    // A pass of the chosen command answers every failure before it, unless it ran in one folder of the project only.
    const folders = its === undefined ? null : new Set(checkParts(its, r.repo_root).map((c) => c.dir));
    if (folders && r.dirs.every((d) => d === null || folders.has(d))) break;
    passes.push(run);
  }
  const state: VerificationState =
    loop_reason !== null ? "stuck_loop" : failure ? "failing" : last_edit_at === null ? "idle" : pass && pass.at >= last_edit_at ? "check_passed" : "unverified";
  const decides = failure ?? (last_edit_at === null ? finished[0] : pass);
  const shown = ({ scopes: _s, text: _t, ...c }: CheckRun): LastCheck => c;
  const unanswered = (f: CheckRun): Failure => ({ ...shown(f), text: f.text, since: Math.max(0, ...passes.filter((r) => answeredBy(f, [r])).map((r) => r.at)) });
  // Each command once, and its newest run only.
  const others = beside.filter((b, i) => b.command !== decides?.command && beside.findIndex((x) => x.command === b.command) === i);
  const also = (status: "ok" | "error"): LastCheck[] => others.filter((b) => b.status === status).slice(0, BESIDE_MAX).map(shown);
  return {
    state, last_check: decides ? shown(decides) : null, last_edit_at, loop_reason, open_check: open,
    beside: [...also("error"), ...(state === "check_passed" && !chosen.length ? [] : also("ok"))],
    failures: failures.map(unanswered), chosen: chosen[0] ?? null, checkouts: null, over: false,
  };
}

/** Why a run is neither a pass nor a failure, or null when it is one of them. */
function provesNothing(r: CheckRow & CheckText): OpenCheck["why"] | null {
  if (r.status === "started") return "no_result";
  if (r.status === "ok") return null;
  if (r.kind === "tests" && ranNoTests(r)) return "no_tests";
  if (r.status === "error") return null;
  return r.error_summary?.startsWith("exit 0") ? "failures_in_output" : "no_result";
}

/** Whether the call of a started row ended after all: its result is filed under the folder the line had moved to. */
function endedElsewhere(db: Db, r: CheckRow): boolean {
  return r.status === "started" && r.call_id !== null && !!stmt(db, "SELECT 1 FROM exec_events WHERE session_id = ? AND call_id = ? AND status <> 'started' LIMIT 1").get(r.session_id, r.call_id);
}

/**
 * Name the checks of a command line ("pytest" in "python3 -m venv .venv && pytest"), with the part they were limited to
 * ("npm test src/a.test.ts") or the option that sets them apart ("go test -race"). Over ssh, the remote check and its host: "sha256sum on build-box".
 */
export function checkLabel(cmd: string | null): string | null {
  return partsLabel(checkParts(cmd));
}

/** `outside`: the folder of a check that is known to have run in no repository. Any other absolute one is not named. */
function partsLabel(parts: readonly CheckPart[], outside: string | null = null): string | null {
  const names = [...new Set(parts.map((p) => {
    const { paths, filters, other } = scopeOf(p.words);
    const name = p.words.slice(0, p.words[1] === "run" ? 3 : 2).filter((w) => !w.startsWith("-")).join(" ");
    const only = paths[0] ?? filters.find((f) => f.startsWith("-"))?.replace(/^-+[\w-]+=(?=.)/, "") ?? other.find((o) => o !== "--check") ?? p.words.find((w) => /^--(workspace|all)$/.test(w));
    return [name, only && !name.includes(only) ? only : "", paths.length > 1 ? `+${paths.length - 1}` : "", p.dir && (p.dir === outside || !path.isAbsolute(p.dir)) ? `in ${p.dir === outside ? path.basename(p.dir) : p.dir}` : "", p.host ? `on ${p.host}` : ""].filter(Boolean).join(" ");
  }))];
  return names.length > 2 ? `${names.slice(0, 2).join(" && ")} && ${names.length - 2} more` : names.join(" && ") || null;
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
  /** The filter is these workstreams and nothing else. */
  workstreams?: readonly string[];
  /** The mission the rows are read for, when they may also hold work of other missions: only its check command counts. */
  mission_id?: string;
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
  const q = openQuestions(db, where, now).n;
  const g = stmt(db, `SELECT COUNT(*) AS n, SUM(decision = 'blocked') AS b FROM guardrail_hits WHERE ts >= ? AND ts < ? AND ${inGroup}`)
    .get(win.from, win.to, ...where.args) as { n: number; b: number | null };
  return {
    live_sessions, spans: s.n, commands: s.c ?? 0, commands_failed: s.f ?? 0, files_edited, last_activity_at: s.last,
    open_questions: q, guardrail_hits: g.n, guardrail_blocked: g.b ?? 0,
  };
}

/** Questions of the group's sessions that wait for the person, and since when the oldest does. */
function openQuestions(db: Db, where: Where, now: number): { n: number; since: number | null } {
  const inGroup = `session_id IN (SELECT session_id FROM sessions WHERE ${where.sql})`;
  const quiet = quietQuestion(now);
  const asked = stmt(db, `SELECT COUNT(*) AS n, MIN(created_at) AS since FROM escalations WHERE status = 'open' AND kind <> 'owner_question' AND NOT ${quiet.sql} AND ${inGroup}`).get(...quiet.args, ...where.args) as { n: number; since: number | null };
  // Blocked Claude Code sessions that say what they need count as questions too (see blockedSessions).
  const blocked = stmt(db,
      `SELECT COUNT(*) AS n, MIN(first_seen_at) AS since FROM agent_blocked WHERE ask_kind IN ('needs_input','question') AND seen_at >= ? AND ${inGroup}
         AND session_id NOT IN (SELECT session_id FROM escalations WHERE status = 'open' AND kind <> 'owner_question')`,
    ).get(now - BLOCKED_FRESH_MS, ...where.args) as { n: number; since: number | null };
  const since = [asked.since, blocked.since].filter((t) => t !== null);
  return { n: asked.n + blocked.n, since: since.length ? Math.min(...since) : null };
}

/** What a session, or the busiest of a group, is doing now. The order is the one a person needs them in. */
export interface Activity {
  state: "waiting" | "limited" | "working" | "quiet" | "paused" | "stopped";
  /** When it began: the question or held send, the refusal, the pause, the stop, or the last sign of a session that went quiet. */
  since: number | null;
  /** When a usage limit resets, if the log said so. */
  until: number | null;
}

/** An active session with no sign for this long and nothing running is shown as quiet: its end may have been missed. */
const QUIET_MS = 10 * MIN;
/** A tool call that has not come back counts as work this long. */
const OPEN_CALL_MS = 60 * MIN;

/** Since when something of the group's sessions waits for the person: a question, or a send held for approval. */
function waitsSince(db: Db, where: Where, now: number): number | null {
  const sends = stmt(db, `SELECT MIN(ts) AS since FROM external_actions WHERE status = 'pending_approval' AND ts > ? AND session_id IN (SELECT session_id FROM sessions WHERE ${where.sql})`)
    .get(now - PENDING_TTL_MS, ...where.args) as { since: number | null };
  const since = [openQuestions(db, where, now).since, sends.since].filter((t) => t !== null);
  return since.length ? Math.min(...since) : null;
}

/** What Mission Control knows of the group beside the ledger's rows. */
export interface ActivityKnown {
  /** Since when something of it is on the person's list (engine/needs-you.ts); null when nothing is. */
  waits?: number | null;
  /** The sessions a pause does not stop, because Align only reads their logs: each counts as what it does. */
  goOn?: ReadonlySet<string>;
}

/**
 * What the group's sessions are doing, from their own state and never from how recent the last event was: `working`
 * ends with the turn. The brief, `align mission`, the page and `align top` all take it from here. Null when the ledger
 * knows no session of the group in the last day.
 */
export function activityFor(db: Db, where: Where, now: number, known: ActivityKnown = {}): Activity | null {
  const waits = known.waits === undefined ? waitsSince(db, where, now) : known.waits;
  if (waits !== null) return { state: "waiting", since: waits, until: null };
  const rows = stmt(db, `SELECT session_id, status, last_active_at, idle_since, EXISTS (SELECT 1 FROM open_calls o WHERE o.session_id = sessions.session_id AND o.ts >= ?) AS in_call
      FROM sessions WHERE ${where.sql} AND last_active_at >= ? ORDER BY last_active_at DESC LIMIT 200`)
    .all(now - OPEN_CALL_MS, ...where.args, now - DAY) as { session_id: string; status: string; last_active_at: number; idle_since: number | null; in_call: number }[];
  if (!rows.length) return null;
  const waiting = rows.find((r) => r.status === "waiting_for_input");
  if (waiting) return { state: "waiting", since: waiting.last_active_at, until: null };
  const paused = rows.filter((r) => r.status === "paused" && !known.goOn?.has(r.session_id));
  // At work until its turn ends. A resumed session is active again in the ledger: one whose turn had ended, and that did
  // nothing since, is not at work. Housekeeping marks a session idle after 30 quiet minutes: a call still open is running.
  const active = rows.filter((r) => r.status !== "ended" && !paused.includes(r) && (r.in_call || !(r.status === "idle" || (r.idle_since !== null && r.idle_since >= r.last_active_at))));
  const ids = new Set(rows.map((r) => r.session_id));
  const limit = limitedSessions(db, now).filter((h) => ids.has(h.session_id));
  const held = new Set(limit.map((h) => h.session_id));
  const works = active.find((r) => !held.has(r.session_id) && (now - r.last_active_at <= QUIET_MS || r.in_call));
  if (works) return { state: "working", since: null, until: null };
  if (limit[0]) return { state: "limited", since: limit[0].at, until: limit[0].resets_at };
  // Claude Code's own word that a job of it stopped at a limit, when Align saw no refusal.
  const stopped = stmt(db, `SELECT MIN(first_seen_at) AS since FROM agent_blocked WHERE ask_kind = 'limit' AND seen_at >= ? AND session_id IN (SELECT session_id FROM sessions WHERE ${where.sql})`)
    .get(now - BLOCKED_FRESH_MS, ...where.args) as { since: number | null };
  if (stopped.since !== null) return { state: "limited", since: stopped.since, until: null };
  if (active[0]) return { state: "quiet", since: active[0].last_active_at, until: null };
  if (paused.length) {
    const at = stmt(db, `SELECT MAX(updated_at) AS at FROM latches WHERE session_id IN (${paused.map(() => "?").join(", ")})`).get(...paused.map((r) => r.session_id)) as { at: number | null };
    return { state: "paused", since: at.at ?? paused[0].last_active_at, until: null };
  }
  return { state: "stopped", since: rows[0].last_active_at, until: null };
}

/** The activity in a few words: `working`, `stopped 12 min ago`, `waiting for you`, `limit until 23:29` (this computer's time). */
export function activityText(a: Activity, now: number): string {
  const passed = (at: number | null) => {
    const m = Math.max(0, Math.round((now - (at ?? now)) / MIN));
    return m < 1 ? "just now" : m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`;
  };
  const p = passed(a.since);
  switch (a.state) {
    case "waiting": return "waiting for you";
    case "limited": return a.until === null ? "stopped by a usage limit, reset time not known" : `limit until ${clock(a.until, now)}`;
    case "quiet": return `no sign of it for ${p}`;
    case "stopped": return p === "just now" ? "stopped just now" : `stopped ${p} ago`;
    default: return a.state;
  }
}

export const activityFields = (a: Activity, now: number) => ({ state: a.state, since: iso(a.since), ...(a.until !== null ? { until: iso(a.until) } : {}), note: activityText(a, now) });

/** A time on this computer's clock, with the day when it is not today. */
function clock(at: number, now: number): string {
  const d = new Date(at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${time}`;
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

/** What the record lacks of a group's sessions in the window. */
export interface PartialRecord {
  /** Sessions with something missing, and how many of the group's sessions were active in the window. */
  sessions: number;
  of: number;
  /** Steps before this moment are missing (the latest such moment), or null when none are missing that way. */
  from: number | null;
  /** Tool calls Align could not take and no log holds (engine/missed.ts), with the times of the first and the last. */
  missed: { calls: number; from: number; to: number } | null;
}

/**
 * Sessions Align began recording partway through (sessions.recorded_from) or lost calls of, when that falls inside the
 * window: a reader must not take what is listed for all the session did. Null when every step of the window is there.
 */
export function partialRecordFor(db: Db, where: Where, win: ResolvedWindow): PartialRecord | null {
  const late = "(recorded_from > ? AND recorded_from < ?)", lost = "(missed_calls > 0 AND missed_to >= ? AND missed_from < ?)";
  const span = [win.from, win.to];
  const r = readStmt(db, "sessions", `SELECT SUM(${late} OR ${lost}) AS n, COUNT(*) AS total, MAX(CASE WHEN ${late} THEN recorded_from END) AS at,
      SUM(CASE WHEN ${lost} THEN missed_calls ELSE 0 END) AS calls, MIN(CASE WHEN ${lost} THEN missed_from END) AS first, MAX(CASE WHEN ${lost} THEN missed_to END) AS last
    FROM sessions WHERE ${where.sql} AND last_active_at >= ?`)
    .get(...span, ...span, ...span, ...span, ...span, ...span, ...where.args, win.from) as { n: number | null; total: number; at: number | null; calls: number | null; first: number | null; last: number | null };
  if (!r.n) return null;
  return { sessions: r.n, of: r.total, from: r.at, missed: r.calls ? { calls: r.calls, from: r.first!, to: r.last! } : null };
}

const minute = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** What is missing, in one clause the brief, align mission show and a handoff share. Times are UTC. */
export function partialText(p: PartialRecord): string {
  const who = p.of === 1 ? "this session" : `${p.sessions} of ${p.of} sessions`;
  const parts: string[] = [];
  if (p.from !== null) parts.push(`Align was off for part of ${who}: work before ${minute(p.from)} UTC is not in this record`);
  if (p.missed) {
    const { calls, from, to } = p.missed;
    parts.push(`Align missed ${plural(calls, "tool call")} of ${who} ${minute(from) === minute(to) ? `at ${minute(from)}` : `between ${minute(from)} and ${minute(to)}`} UTC, and ${calls === 1 ? "it is" : "they are"} not in this record`);
  }
  return parts.join("; ");
}

/** A command name for prose: no quotes, angle brackets or newlines, at most 40 characters. */
function cmdLabel(c: string | null): string {
  const t = (c ?? "a check").replace(/["'`<>\r\n]/g, "").trim();
  return t.length > 40 ? t.slice(0, 37) + "..." : t || "a check";
}

const LABEL: Record<VerificationState, string> = { check_passed: "Check passed", failing: "Failing", stuck_loop: "Stuck in a loop", unverified: "Unverified", idle: "Idle" };
const COUNTED: Record<VerificationState, string> = { failing: "failing", stuck_loop: "stuck", unverified: "not checked", check_passed: "with checks passed", idle: "with no edits" };

/** "2 failing, 1 stuck, 3 with checks passed": the checkouts of a group by state, what needs the person first. Empty for a single one. */
export function checkoutsText(c: Checkouts): string {
  const states = NEEDS_FIRST.filter((s) => c.counts[s]);
  return states.length === 1 && c.counts[states[0]] === 1 ? "" : states.map((s) => `${c.counts[s]} ${COUNTED[s]}`).join(", ");
}

/** The checkout a reading is about, by its branch, else its folder. Both are names an agent can choose. */
export function checkoutName(c: Checkouts): string | null {
  return c.branch ?? c.folder;
}

const result = (c: LastCheck): string => `${cmdLabel(c.command)} ${c.status === "ok" ? "passed" : `failed${c.exit_code != null ? ` (exit ${c.exit_code})` : ""}`}`;

/** What a run that proves nothing did, for `tail` of the brief's line and the handoff. */
export function openCheckText(o: Pick<OpenCheck, "command" | "why">, when: string): string {
  const name = cmdLabel(o.command);
  if (o.why === "no_tests") return `${name} ran no tests ${when}`;
  if (o.why === "failures_in_output") return `${name} exited 0 ${when}, but its output reports failures`;
  return `${name} started ${when} and Align has no result for it`;
}

/** The runs beside the deciding one, named as what they are: "npm run lint failed (exit 1) 2m ago, prettier passed 1m ago (formatting only)". */
export function besideText(v: Pick<Verification, "beside">, when: (at: number) => string): string {
  return v.beside.map((c) => `${result(c)} ${when(c.at)}${c.status === "ok" && c.kind && STYLE_ONLY.has(c.kind) ? ` (${KIND_WORDS[c.kind]})` : ""}`).join(", ");
}

/** The newest check in another checkout, for a reading whose own checkout has none. */
export function otherCheckText(c: NonNullable<Checkouts["other_check"]>, when: (at: number) => string): string {
  return `${result(c)} ${when(c.at)}${c.in ? ` in ${plain(c.in, 60)}` : " in another checkout"}`;
}

export const OVER_TEXT = "the checkout it worked in landed or was removed";

/** One deterministic line: state, work done, the check that decides the state, then anything waiting on the human. */
export function narrative(v: Verification, f: NarrativeFacts, now: number, partial: PartialRecord | null = null): string {
  const counts = v.checkouts && checkoutsText(v.checkouts);
  const work: string[] = counts ? [counts] : [];
  if (f.live_sessions) work.push(plural(f.live_sessions, "live session"));
  if (f.files_edited) work.push(`${plural(f.files_edited, "file")} edited`);
  if (f.commands) work.push(`${plural(f.commands, "command")}${f.commands_failed ? ` (${f.commands_failed} failed)` : ""}`);
  const spanClause = f.spans ? ` in ${plural(f.spans, "work span")}, last ${ago(f.last_activity_at, now)}` : "";
  const lc = v.last_check;
  const when = (at: number) => ago(at, now);
  let check: string;
  let others = 0;
  switch (v.state) {
    case "check_passed":
      check = `${result(lc!)} ${when(lc!.at)}, after the last edit`;
      break;
    case "failing":
      others = new Set(v.failures.map((c) => c.command)).size - 1;
      check = `${result(lc!)} ${when(lc!.at)}${others > 0 && !v.checkouts && !v.chosen ? `, and ${plural(others, "other check")} failed before it` : ""}`;
      break;
    case "stuck_loop":
      check = `repeating: ${(v.loop_reason ?? "the same failing step").replace(/[<>\r\n]/g, "").slice(0, 80)}`;
      break;
    case "unverified":
      check = v.chosen ? `${cmdLabel(v.chosen)}, this mission's check command, has not passed since the last edit ${when(v.last_edit_at!)}`
        : lc ? `edited ${when(v.last_edit_at!)}, after the last check (${result(lc)} ${when(lc.at)})`
          : v.open_check ? "no test, build or type check result after the edits" : "no test, build or type check after the edits";
      break;
    default:
      check = v.over ? `${OVER_TEXT}${lc ? `; last check there: ${result(lc)} ${when(lc.at)}` : ""}` : lc ? `no code edits${partial ? " on record" : ""}; last check ${result(lc)} ${when(lc.at)}` : `no code edits${partial ? " on record" : ""}`;
  }
  const at = v.checkouts ? checkoutName(v.checkouts) : null;
  if (at) check += ` in ${plain(at, 60)}`;
  const tail: string[] = [];
  if (v.checkouts?.other_check) tail.push(otherCheckText(v.checkouts.other_check, when));
  if (v.beside.length) tail.push(besideText(v, when));
  if (v.open_check) tail.push(openCheckText(v.open_check, when(v.open_check.at)));
  if (partial) tail.push(partialText(partial));
  if (f.open_questions) tail.push(`${plural(f.open_questions, "question")} waiting for you`);
  if (f.guardrail_hits) tail.push(`guardrails hit ${f.guardrail_hits}x${f.guardrail_blocked ? ` (${f.guardrail_blocked} blocked)` : ""}`);
  const head = work.length ? work.join(", ") + spanClause + "; " : spanClause ? spanClause.trim() + "; " : "";
  return `${LABEL[v.state]}: ${head}${check}${tail.length ? "; " + tail.join("; ") : ""}.`;
}

/** The same for programs: align_brief, align mission show --json. */
export const partialFields = (p: PartialRecord) => ({
  sessions: p.sessions,
  ...(p.from !== null ? { recorded_from: iso(p.from) } : {}),
  ...(p.missed ? { missed_calls: p.missed.calls, missed_from: iso(p.missed.from), missed_to: iso(p.missed.to) } : {}),
  note: partialText(p),
});

export function checkOutcomeTail(db: Db, spanId: string): string | null {
  const row = stmt(db, "SELECT outcome_tail FROM exec_spans WHERE span_id = ?").get(spanId) as { outcome_tail: string | null } | undefined;
  return row?.outcome_tail ?? null;
}

/** The last two lines of one check run's own output. */
export function checkTail(db: Db, event_id: number): string | null {
  const tail = (stmt(db, "SELECT verify_tail FROM exec_events WHERE event_id = ?").get(event_id) as { verify_tail: string | null } | undefined)?.verify_tail;
  return tail?.split(/\r?\n/).filter((l) => l.trim()).slice(-2).join(" | ") || null;
}

/** The deciding check's output: its span's outcome, or its own last lines when another check ran in that span after it. */
function decidingTail(db: Db, check: LastCheck): string | null {
  if (!check.span_id) return null;
  const newer = check.event_id !== undefined && stmt(db, "SELECT 1 FROM exec_events WHERE span_id = ? AND is_verify = 1 AND event_id > ? LIMIT 1").get(check.span_id, check.event_id);
  return newer ? checkTail(db, check.event_id!) : checkOutcomeTail(db, check.span_id);
}

/**
 * Latest outcome evidence in the group: the newest commit, or else the output of the check that decided the
 * verification state (that check's own, so a passing check never shows a failure's output, nor a failure a pass's).
 */
export function latestOutcome(db: Db, where: Where, win: ResolvedWindow, check?: LastCheck | null): { tail: string | null; commit: { sha: string; subject: string } | null } {
  const r = stmt(
    db,
    `SELECT git_milestones_json, milestone_at FROM exec_spans WHERE ${where.sql} AND ended_at >= ? AND started_at < ?
       AND git_milestones_json IS NOT NULL ORDER BY ended_at DESC LIMIT 1`,
  ).get(...where.args, win.from, win.to) as { git_milestones_json: string | null; milestone_at: number | null } | undefined;
  const ms = r?.git_milestones_json ? (JSON.parse(r.git_milestones_json) as { sha: string; subject: string }[]) : [];
  const tail = check ? decidingTail(db, check) : null;
  // Whichever came last: a check after the newest commit speaks for the current state.
  const commit = ms.length && !(tail && check && check.at > (r?.milestone_at ?? 0)) ? ms[ms.length - 1] : null;
  return { tail, commit };
}

const plain = (t: string, n: number) => {
  const x = t.replace(/[<>\r\n]/g, " ").replace(/\s+/g, " ").trim();
  return x.length > n ? x.slice(0, n - 3) + "..." : x;
};

/**
 * Level 3 projection: where this group is heading if nobody intervenes, in a few words. Order: waiting on a human, the
 * count of its checkouts by state, stuck, running something now, failing, then check passed / unverified / idle.
 */
export function projection(db: Db, where: Where, v: Verification, f: NarrativeFacts, now: number, activity: Activity | null = activityFor(db, where, now)): string {
  if (f.open_questions) return `waiting on your answer to ${plural(f.open_questions, "question")}`;
  const doing = activity ? activityText(activity, now) : "idle";
  const counts = v.checkouts && checkoutsText(v.checkouts);
  if (counts) return `${counts}; ${doing}`;
  if (v.state === "stuck_loop") return `stuck: ${plain(v.loop_reason ?? "repeating the same step", 70)}`;
  const running = stmt(
    db,
    `SELECT o.ts, e.cmd_prefix, e.tool_name FROM open_calls o JOIN exec_events e ON e.event_id = o.event_id
     WHERE o.ts >= ? AND o.session_id IN (SELECT session_id FROM sessions WHERE ${where.sql}) ORDER BY o.ts LIMIT 1`,
  ).get(now - 30 * MIN, ...where.args) as { ts: number; cmd_prefix: string | null; tool_name: string | null } | undefined;
  if (running) return `running ${plain(running.cmd_prefix ?? running.tool_name ?? "a tool", 40)} for ${ago(running.ts, now).replace(" ago", "")}`;
  if (v.state === "failing") return `${doing} with ${cmdLabel(v.last_check?.command ?? null)} failing`;
  if (v.state === "check_passed") return `${cmdLabel(v.last_check?.command ?? null)} passed after the last edit${v.open_check ? `, ${v.open_check.why === "no_tests" ? `${cmdLabel(v.open_check.command)} ran no tests` : `no result for ${cmdLabel(v.open_check.command)}`}` : ""}; ${doing}`;
  if (v.state === "unverified") {
    const since = v.last_check?.at ?? 0;
    const n = (stmt(
      db,
      `SELECT COUNT(*) AS n FROM exec_events WHERE ${where.sql} AND kind = 'file_edit' AND ts > ? AND status IN ('ok','unconfirmed') AND ${codeFileSql()}`,
    ).get(...where.args, since) as { n: number }).n;
    return activity?.state === "working" ? `editing; ${plural(n, "code edit")} not yet checked` : `${doing} with ${plural(n, "code edit")} not checked`;
  }
  return activity?.state === "working" ? "working, no code edits" : doing;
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
  const partial = partialRecordFor(db, where, win);
  let line = narrative(v, facts, now, partial);
  // Fold the newest outcome into the narrative: the check's own words, or the commit that landed.
  if (out.commit) line = line.replace(/\.$/, `; committed ${out.commit.sha.slice(0, 7)} "${plain(out.commit.subject, 60)}".`);
  else if (out.tail) line = line.replace(/\.$/, `; latest check output: "${plain(out.tail, 80)}".`);
  const pivot = intent ? untrusted("user_prompt", tildePaths(intent.text)) : null;
  const activity = activityFor(db, where, now);
  return {
    narrative: line,
    projection: projection(db, where, v, facts, now, activity),
    ...(activity ? { activity: activityFields(activity, now) } : {}),
    session_goal: intent?.goal && intent.goal !== intent.text ? untrusted("user_prompt", tildePaths(intent.goal)) : intent?.goal ? pivot : null,
    latest_pivot: intent?.goal && intent.goal === intent.text ? null : pivot,
    ...(intent ? { pivot_at: iso(intent.at), intent_session: intent.session_id } : {}),
    verification_state: v.state,
    verification: {
      last_check: v.last_check ? { command: v.last_check.command ? untrusted("exec_log", v.last_check.command) : null, status: v.last_check.status, exit_code: v.last_check.exit_code, at: iso(v.last_check.at) } : null,
      last_edit_at: iso(v.last_edit_at),
      ...(v.open_check ? { no_result_for: { command: v.open_check.command ? untrusted("exec_log", v.open_check.command) : null, started_at: iso(v.open_check.at), why: v.open_check.why } } : {}),
      ...(v.beside.length ? { does_not_count: v.beside.map((c) => ({ command: untrusted("exec_log", c.command ?? "a check"), kind: c.kind, status: c.status, ...(c.status === "error" ? { exit_code: c.exit_code } : {}), at: iso(c.at) })) } : {}),
      ...(v.chosen ? { chosen_command: untrusted("exec_log", plain(v.chosen, 80)) } : {}),
      ...(v.checkouts ? { checkouts: { ...v.checkouts.counts, note: checkoutsText(v.checkouts) || "in another checkout than the session's own", ...(v.checkouts.folder ? { shown: untrusted("path", `${v.checkouts.folder}${v.checkouts.branch ? ` (${v.checkouts.branch})` : ""}`) } : {}), ...(v.checkouts.other_check ? { other_check: untrusted("exec_log", otherCheckText(v.checkouts.other_check, (at) => `at ${iso(at)}`)) } : {}) } } : {}),
      ...(v.over ? { note: OVER_TEXT } : {}),
    },
    ...(partial ? { partial_record: partialFields(partial) } : {}),
  };
}

/** One stall in a few words, the same in the brief, `align lane list` and `align mission show`. */
export function stallText(d: Record<string, unknown>): string {
  const tool = typeof d.oldest_tool === "string" && d.oldest_tool ? d.oldest_tool.slice(0, 60) : "tool";
  if (d.reason === "tool_call_open") return `tool call open ${d.minutes}m (${tool})`;
  if (d.reason === "busy_without_events") return `busy but silent ${d.minutes}m`;
  return `interrupt undelivered ${d.minutes}m`;
}
