// Failover (spec 5.2.3; PLAN PR 5 task 7): when a harness reaches its usage limit or its provider keeps failing, name
// the next healthy harness on the mission's ladder, ask the person (or, with the mission's automatic switch on, act),
// and hand the mission to that harness with its handoff.
//
// This module is the only writer of the `failovers` table and of `missions.auto_failover` (D13). It starts no program
// and imports no subprocess module: the hand-over runs through the injected FailoverDispatch (engine/dispatch.ts
// failoverDispatch, a wrapper of delegate), so every rule of a delegated task applies to a switch too (the peer rate
// limit, the strict-lock refusal, the spawn opt-in). No await runs inside tx() (D24).
//
// One failovers row is one stop of one harness on one mission:
//   prompted    waiting for an answer (a person's tap or command, or the automatic switch)
//   dispatched  the task was handed to `to_harness`; `note` says how it was delivered
//   held        the person chose to wait
//   failed      nothing was switched; `note` says why and what to run
//   no_target   no other harness on the ladder was available
//
// The watchdog's failover step, for each session where detectors.ts quotaOrOverload fires:
//   1. openFailover(...)                      null: this stop already has a row from the last 30 minutes; do nothing
//   2. pickTarget(...) and firstHealthy(...)  the next harness, or null
//   3. setFailoverTarget(db, id, target)      stores the target the prompt names; null closes the row as no_target
//   4. row still prompted, autoFailoverDue(...) and a dispatch port: decideFailover(..., { decision: "failover",
//      by: "auto", via: null }, dispatch, now)
//   5. enqueueNotification(db, failoverNotice(row, missionTitle), now): the prompt card for a prompted row, else the
//      result
// A session with no mission cannot be handed over by Align (a delegated task needs a mission): its row is opened
// already closed (failed) with a note that says to run `align handoff`, so no prompt waits for an answer nobody can
// give.
//
// Text: a row's note and every notice are built from harness labels, the mission title, times and Align's own
// sentences. Nothing from a transcript or a command is ever put in them (pr5.md security rules).
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { HOUR, MIN } from "../time.ts";
import { canonicalJson } from "../v3/canonical.ts";
import { bindConfirmation, confirmationCovers, newestBoundConfirmation, relaxWhat, type ProofVerifier, type RelaxRequest } from "./confirm.ts";
import { PROVIDER_ERROR_TOOLS, providerUnavailable } from "./detectors.ts";
import type { FailoverDispatch } from "./dispatch.ts";
import { materializeHandoff } from "./handoff.ts";
import { harnessLabel } from "./mailbox.ts";
import { PENDING_TTL_MS } from "./mc-thresholds.ts";
import { MISSION_ID, normalizeHarness } from "./missions.ts";
import { ackNotifications, type NotifyInput } from "./notify.ts";
import { stripUnsafeText } from "./text-checks.ts";

export type { FailoverDispatch } from "./dispatch.ts";

export type FailoverReason = "usage_limit" | "overload";
export type FailoverStatus = "prompted" | "dispatched" | "held" | "failed" | "no_target";
export type FailoverDecider = "human_cli" | "human_remote" | "auto";
export type FailoverVia = "slack" | "teams" | "telegram";

export interface FailoverCandidate {
  harness: string;
  healthy: boolean;
  /** Why it is not healthy, or null. */
  why: string | null;
}

export interface FailoverRow {
  /** "fo_" + 16 hex */
  failover_id: string;
  mission_id: string | null;
  /** The session that stopped. */
  session_id: string;
  from_harness: string;
  /** The harness the prompt names, then the one the task went to. */
  to_harness: string | null;
  reason: FailoverReason;
  status: FailoverStatus;
  decided_by: string | null;
  decided_via: string | null;
  note: string | null;
  created_at: number;
  decided_at: number | null;
}

export interface FailoverDecision {
  /** "failover" switches; "hold" (the Hold button, a card's `deny`) leaves the mission where it is. */
  decision: "failover" | "hold";
  /**
   * The path the decision came by. "agent_cli" is `align mission failover <id>` run from an agent's shell: no person
   * decided, so the row's decided_by stays empty (its CHECK list has no agent value and cannot be widened, D12) and
   * its note ends with AGENT_SHELL_NOTE. An agent's shell can switch only; it cannot answer Hold.
   */
  by: FailoverDecider | "agent_cli";
  /** The remote transport a person answered through; null (or left out) for a terminal and for the automatic switch. */
  via?: FailoverVia | null;
  /** The harness to switch to; left out, the one the prompt named, else the first healthy one on the ladder. */
  to?: string | null;
}

/** A harness with a provider error this recently is passed over (spec 5.2.3). */
export const FAILOVER_QUIET_MS = 15 * MIN;
/** At most one automatic switch per mission in this long. */
export const AUTO_FAILOVER_SPACING_MS = 6 * HOUR;
/** One row per stop: the same mission (else session) and harness opens no second row within this long. */
export const FAILOVER_REOPEN_MS = 30 * MIN;
/** The ladder of a mission that has none of its own (the missions.failover_ladder_json default). */
export const DEFAULT_LADDER: readonly string[] = Object.freeze(["claude-code", "codex", "antigravity"]);
/** Entries of a ladder read at most. */
export const LADDER_MAX = 8;
/** Distinct (harness, error) pairs of the last 15 minutes read at most when looking for harnesses to pass over. */
const ERRORED_ROWS_MAX = 2_000;

/** The task a switch hands over. The mission's handoff travels with it in the work packet (dispatch.ts workPacket). */
export const FAILOVER_TASK = "Continue this mission from the handoff. The previous harness stopped because it reached its usage limit.";
export const FAILOVER_TASK_OVERLOAD = "Continue this mission from the handoff. The previous harness stopped because its provider kept returning errors.";

/** A decision's input that the caller must fix (an unknown row, harness or field). Nothing was written. */
export class FailoverError extends Error {
  code: "unknown_failover" | "unknown_harness" | "same_harness" | "invalid_decision";
  constructor(code: FailoverError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const REASONS: ReadonlySet<string> = new Set(["usage_limit", "overload"]);
const DECIDERS: ReadonlySet<string> = new Set(["human_cli", "human_remote", "auto", "agent_cli"]);
/** The end of the note of a row an agent's shell switched: who asked, since decided_by cannot say it. */
export const AGENT_SHELL_NOTE = "Asked for from an agent's shell, not by you.";
/** Why an agent's shell cannot run `align mission failover` on a stop the person answered with Hold. */
export const HELD_BY_PERSON_TEXT = "This stop was answered with Hold. Only a person can change that answer.";
const VIAS: ReadonlySet<string> = new Set(["slack", "teams", "telegram"]);
const FAILOVER_ID = /^fo_[a-f0-9]{16}$/;
const DETAIL_MAX = 200, NOTE_MAX = 500, TITLE_MAX = 80;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const COLS = "failover_id, mission_id, session_id, from_harness, to_harness, reason, status, decided_by, decided_via, note, created_at, decided_at";

// ---- text -----------------------------------------------------------------------------------------------------------

/** One clean line of at most `max` characters. */
function line(v: unknown, max: number): string {
  const s = stripUnsafeText(typeof v === "string" ? v : "", false).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s;
}

/** A sentence: the text with an end mark. */
function sentence(v: unknown, max: number): string {
  const s = line(v, max);
  return !s || /[.!?]$/.test(s) ? s : `${s}.`;
}

/**
 * "reached its usage limit" or the words for a provider that keeps failing. The one place these words are written:
 * the desktop notice, the Slack card (remote/remote-text.ts) and the terminal all say the same about one stop. The
 * reason "overload" covers rate limit errors and every 5xx answer, so the words name what Align saw, not a cause.
 */
export function stopWords(reason: FailoverReason): string {
  return reason === "usage_limit" ? "reached its usage limit" : "keeps failing with provider errors";
}

/** The harness id a command line takes: the normalized id, else a plain word. */
function harnessArg(h: string | null): string {
  return h ? normalizeHarness(h) ?? "<harness>" : "<harness>";
}

/**
 * "Resets at 14:00." for a reset time later today (local time), "Resets at 09:30 on Dec 16." for another day, and ""
 * when the time is unknown or already past. `resets_at` is epoch milliseconds or an ISO time (the detector's
 * detail.resets_at).
 */
export function resetText(resets_at: number | string | null | undefined, now: number): string {
  const at = typeof resets_at === "number" ? resets_at : typeof resets_at === "string" && resets_at ? Date.parse(resets_at) : Number.NaN;
  if (!Number.isFinite(at) || !Number.isFinite(now) || at <= now) return "";
  const d = new Date(at);
  const today = new Date(now);
  const two = (n: number): string => String(n).padStart(2, "0");
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? `Resets at ${clock}.` : `Resets at ${clock} on ${MONTHS[d.getMonth()]} ${d.getDate()}.`;
}

/** The note of a switch that has no dispatch port: active push is off in this process. */
export function needsPushNote(mission_id: string, to: string): string {
  return `Switching needs active push. Run \`align mission failover ${mission_id} --to ${harnessArg(to)}\` in a terminal.`;
}

/** The words noMissionNote uses when no target is known; failoverNotice puts the target's name in their place. */
const NO_MISSION_OTHER_APP = "another coding app";

/** The note of a stop Align cannot hand over because its session has no mission. */
export function noMissionNote(to: string | null): string {
  return `This session is not on a mission, so Align cannot hand its work over. Run \`align handoff\` in its folder and start ${to ? harnessLabel(to) : NO_MISSION_OTHER_APP} with the result.`;
}

/** The sentence of a stop with nowhere to go. */
export function noTargetText(from_harness: string, reason: FailoverReason): string {
  return `${harnessLabel(from_harness)} ${stopWords(reason)} and no other coding app on the list is available.`;
}

// ---- rows -----------------------------------------------------------------------------------------------------------

type Raw = Record<string, unknown>;

function toRow(r: Raw): FailoverRow {
  const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    failover_id: String(r.failover_id),
    mission_id: str(r.mission_id),
    session_id: String(r.session_id),
    from_harness: String(r.from_harness),
    to_harness: str(r.to_harness),
    reason: String(r.reason) as FailoverReason,
    status: String(r.status) as FailoverStatus,
    decided_by: str(r.decided_by),
    decided_via: str(r.decided_via),
    note: str(r.note),
    created_at: Number(r.created_at),
    decided_at: r.decided_at === null || r.decided_at === undefined ? null : Number(r.decided_at),
  };
}

export function getFailover(db: Db, failover_id: string): FailoverRow | null {
  if (typeof failover_id !== "string" || !FAILOVER_ID.test(failover_id)) return null;
  const r = stmt(db, `SELECT ${COLS} FROM failovers WHERE failover_id = ?`).get(failover_id) as Raw | undefined;
  return r ? toRow(r) : null;
}

/** A mission's rows (every mission's when none is named), newest first, at most `limit` (1 to 200). */
export function listFailovers(db: Db, f: { mission_id?: string | null; status?: FailoverStatus | null } = {}, limit = 20): FailoverRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.mission_id) {
    where.push("mission_id = ?");
    args.push(f.mission_id);
  }
  if (f.status) {
    where.push("status = ?");
    args.push(f.status);
  }
  const n = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 20;
  const rows = stmt(db, `SELECT ${COLS} FROM failovers${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, failover_id DESC LIMIT ?`).all(...args, n) as Raw[];
  return rows.map(toRow);
}

function newFailoverId(): string {
  return `fo_${randomBytes(8).toString("hex")}`;
}

function insertRow(db: Db, r: { mission_id: string | null; session_id: string; from_harness: string; to_harness: string | null; reason: FailoverReason; status: FailoverStatus; note: string | null; decided_at: number | null }, now: number): FailoverRow {
  const id = newFailoverId();
  stmt(db,
    `INSERT INTO failovers (failover_id, mission_id, session_id, from_harness, to_harness, reason, status, note, created_at, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, r.mission_id, r.session_id, r.from_harness, r.to_harness, r.reason, r.status, r.note, now, r.decided_at);
  return getFailover(db, id)!;
}

// ---- ladder and target ----------------------------------------------------------------------------------------------

function parseLadder(json: unknown): string[] | null {
  if (typeof json !== "string" || json.length > 4_000) return null;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const item of v.slice(0, 64)) {
    const h = normalizeHarness(typeof item === "string" ? item : null);
    if (h && !out.includes(h)) out.push(h);
  }
  return out.length ? out.slice(0, LADDER_MAX) : null;
}

/**
 * The mission's ladder: missions.failover_ladder_json, each entry read through normalizeHarness (an unknown name is
 * dropped, a repeat is read once), at most LADDER_MAX entries. The default ladder when there is no mission, or its
 * column holds nothing usable.
 */
export function ladderFor(db: Db, mission_id: string | null): string[] {
  if (typeof mission_id === "string" && MISSION_ID.test(mission_id)) {
    const r = stmt(db, "SELECT failover_ladder_json FROM missions WHERE mission_id = ?").get(mission_id) as { failover_ladder_json: unknown } | undefined;
    const own = parseLadder(r?.failover_ladder_json);
    if (own) return own;
  }
  return [...DEFAULT_LADDER];
}

/**
 * The harnesses with a provider error in the last FAILOVER_QUIET_MS: a usage limit, an overload, or a sign-in or
 * billing error (detectors.ts providerUnavailable). The index also holds failed tool calls of kind `control` that have
 * nothing to do with a provider (update_plan, view_image, Skill and others), so rows are kept by tool name and by
 * what their error text says, never by kind and status alone.
 */
function erroredHarnesses(db: Db, now: number): Set<string> {
  const rows = stmt(db,
    `SELECT harness, tool_name, error_summary FROM exec_events INDEXED BY ev_control_err
      WHERE kind = 'control' AND status = 'error' AND ts > ? AND ts <= ? AND tool_name IN (${PROVIDER_ERROR_TOOLS.map(() => "?").join(", ")})
      GROUP BY harness, tool_name, error_summary LIMIT ${ERRORED_ROWS_MAX}`,
  ).all(now - FAILOVER_QUIET_MS, now + MIN, ...PROVIDER_ERROR_TOOLS) as { harness: string; tool_name: string | null; error_summary: string | null }[];
  const out = new Set<string>();
  for (const r of rows) if (providerUnavailable(r.tool_name, r.error_summary)) out.add(normalizeHarness(r.harness) ?? r.harness);
  return out;
}

/**
 * Where a stop of `from` could go: every other harness on the ladder, in ladder order, each marked healthy or not. A
 * harness is not healthy when any of its sessions had a provider error in the last 15 minutes (erroredHarnesses; a
 * failed tool call of its own is not one), or when `installed`
 * says false for it (null means unknown, which is not a reason to pass it over). The first healthy one wins
 * (firstHealthy). This is the failover ladder; dispatch.ts has its own pickTarget, which picks a session.
 */
export function pickTarget(db: Db, from: string, ladder: readonly string[], now: number, installed: (h: string) => boolean | null): FailoverCandidate[] {
  const self = normalizeHarness(from) ?? from;
  const errored = erroredHarnesses(db, now);
  const out: FailoverCandidate[] = [];
  for (const raw of ladder) {
    const h = normalizeHarness(raw);
    if (!h || h === self || out.some((c) => c.harness === h)) continue;
    let why: string | null = null;
    if (errored.has(h)) why = "provider errors in the last 15 minutes";
    else {
      let there: boolean | null = null;
      try {
        there = installed(h);
      } catch {
        there = null;
      }
      if (there === false) why = "not installed";
    }
    out.push({ harness: h, healthy: why === null, why });
  }
  return out;
}

/** The first healthy candidate's harness, or null. */
export function firstHealthy(candidates: readonly FailoverCandidate[]): string | null {
  return candidates.find((c) => c.healthy)?.harness ?? null;
}

// ---- open -----------------------------------------------------------------------------------------------------------

/**
 * Record a stop. Returns the new row, or null while the same mission (the same session, for a stop with no mission)
 * and harness already has a row from the last 30 minutes, whatever its state: one stop is asked about once. The row is
 * `prompted`; a stop with no mission is closed at once (`failed`, see the file header). `detail` is Align's own text
 * about the stop (resetText), kept as the row's note until a decision replaces it. Throws a TypeError for a caller's
 * mistake (no session, an unknown reason, a mission id of the wrong form).
 */
export function openFailover(db: Db, a: { session_id: string; mission_id: string | null; from_harness: string; reason: FailoverReason; detail: string }, now: number): FailoverRow | null {
  if (!a || typeof a.session_id !== "string" || !a.session_id) throw new TypeError("A failover needs the session that stopped.");
  if (typeof a.from_harness !== "string" || !a.from_harness) throw new TypeError("A failover needs the harness that stopped.");
  if (!REASONS.has(a.reason)) throw new TypeError(`Unknown failover reason: ${String(a.reason)}`);
  if (a.mission_id !== null && (typeof a.mission_id !== "string" || !MISSION_ID.test(a.mission_id))) throw new TypeError("A failover's mission id must be a mission id or null.");
  if (!Number.isFinite(now)) throw new TypeError("A failover needs a time.");
  const from = normalizeHarness(a.from_harness) ?? line(a.from_harness, 40);
  const detail = sentence(a.detail, DETAIL_MAX);
  return tx(db, () => {
    const since = now - FAILOVER_REOPEN_MS;
    const recent = a.mission_id
      ? stmt(db, "SELECT 1 FROM failovers WHERE from_harness = ? AND created_at > ? AND mission_id = ? LIMIT 1").get(from, since, a.mission_id)
      : stmt(db, "SELECT 1 FROM failovers WHERE from_harness = ? AND created_at > ? AND mission_id IS NULL AND session_id = ? LIMIT 1").get(from, since, a.session_id);
    if (recent) return null;
    if (a.mission_id === null) {
      return insertRow(db, { mission_id: null, session_id: a.session_id, from_harness: from, to_harness: null, reason: a.reason, status: "failed", note: [detail, noMissionNote(null)].filter(Boolean).join(" "), decided_at: now }, now);
    }
    return insertRow(db, { mission_id: a.mission_id, session_id: a.session_id, from_harness: from, to_harness: null, reason: a.reason, status: "prompted", note: detail || null, decided_at: null }, now);
  });
}

/**
 * Store the harness a prompt names (`to`), or close the row as `no_target` when there is none (`to` null). Changes
 * only a row that is still `prompted`, and returns the row as it is afterwards. Throws FailoverError for an unknown
 * row or harness, or a target that is the harness that stopped.
 */
export function setFailoverTarget(db: Db, failover_id: string, to: string | null, now: number): FailoverRow {
  const row = getFailover(db, failover_id);
  if (!row) throw new FailoverError("unknown_failover", "No such failover.");
  if (to === null) {
    const note = [noTargetText(row.from_harness, row.reason), row.note].filter(Boolean).join(" ");
    stmt(db, "UPDATE failovers SET status = 'no_target', to_harness = NULL, note = ?, decided_at = ? WHERE failover_id = ? AND status = 'prompted'").run(line(note, NOTE_MAX), now, failover_id);
  } else {
    stmt(db, "UPDATE failovers SET to_harness = ? WHERE failover_id = ? AND status = 'prompted'").run(targetOf(row, to), failover_id);
  }
  return getFailover(db, failover_id)!;
}

/** `to` as a harness id that is not the one that stopped. */
function targetOf(row: FailoverRow, to: string): string {
  const h = normalizeHarness(to);
  if (!h) throw new FailoverError("unknown_harness", `"${line(to, 40).replace(/[^A-Za-z0-9._-]+/g, "")}" is not a coding app Align knows.`);
  if (h === (normalizeHarness(row.from_harness) ?? row.from_harness)) throw new FailoverError("same_harness", `${harnessLabel(h)} is the coding app that stopped. Name another one.`);
  return h;
}

// ---- changing a Hold ------------------------------------------------------------------------------------------------
//
// Hold is the person's answer. A terminal alone is not proof of a person (an agent passes the terminal check under a
// pseudo-terminal with its markers removed, D34), so turning a held stop back into a switch takes the person's signed
// approval for exactly that row and the coding app asked for (kind cli_override, command failover_reopen_held), spent
// in the transaction that reopens the row.

/** The cli_override command of `align mission failover <id>` on a stop the person answered with Hold, and what its approval is bound to. */
export const FAILOVER_HOLD_COMMAND = "failover_reopen_held";
export const failoverHoldBinding = (failover_id: string): string => `${FAILOVER_HOLD_COMMAND}:${failover_id}`;

/**
 * The SHA-256 a Hold change carries: the row and the coding app asked for (failoverPayloadSha256; null: Align picks
 * one), and the Hold as the person left it (who answered, on what, and when).
 */
export function failoverHoldSha256(row: FailoverRow, to: string | null): string {
  return createHash("sha256").update(canonicalJson({
    v: 1, kind: "failover_hold_change", payload_sha256: failoverPayloadSha256(row, to ?? null), status: row.status, decided_by: row.decided_by ?? null,
    decided_via: row.decided_via ?? null, decided_at: row.decided_at == null ? null : Math.trunc(Number(row.decided_at)),
  })).digest("hex");
}

/**
 * What the person is asked to confirm before a held stop becomes a switch. Fixed words plus the mission's title
 * (cleaned to one line), the harness labels and the mission id; what is signed names the row id and the hash, never
 * the title.
 */
export function failoverHoldRequest(row: FailoverRow, mission: { mission_id: string; title: string | null }, to: string | null): RelaxRequest {
  const title = line(mission.title ?? "", TITLE_MAX) || mission.mission_id;
  const dest = to ? harnessLabel(to) : "another of your coding apps";
  return {
    kind: "cli_override",
    what: relaxWhat("cli_override", { command: FAILOVER_HOLD_COMMAND, target: row.failover_id, sha256: failoverHoldSha256(row, to) }),
    statement: `Change your Hold to a switch? Mission: ${title} (${mission.mission_id}). ${harnessLabel(row.from_harness)} stopped and you answered Hold. `
      + `Align hands the work to ${dest} now, and that app then uses your plan or credit there.`,
  };
}

/** The person's approval to change a Hold: the recorded confirmation (confirmCli), the coding app asked for, and the verifier that checks it. */
export interface HoldChange {
  readonly proof_id: string;
  readonly to: string | null;
  readonly verifier: ProofVerifier;
}

/** True when `change` is the person's signed approval for exactly this held row and target; it is spent (bound) here. */
function spendHoldChange(db: Db, row: FailoverRow, change: HoldChange | null, now: number): boolean {
  if (!change || typeof change.proof_id !== "string") return false;
  const sha = failoverHoldSha256(row, change.to);
  const covers = confirmationCovers(db, change.verifier, change.proof_id, "cli_override", (w) => {
    const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
    return o.command === FAILOVER_HOLD_COMMAND && o.target === row.failover_id && o.sha256 === sha;
  });
  return covers && bindConfirmation(db, change.proof_id, failoverHoldBinding(row.failover_id), now);
}

/**
 * The row `align mission failover <mission id>` decides: the mission's newest row that still waits for an answer
 * (prompted in the last 24 hours), else a new prompted row copied from its newest row of the last 24 hours that
 * switched nothing (failed, held or no_target), so the command a failed switch prints can be run. Null when the
 * mission has no such row: nothing stopped, or the mission was already handed over (a dispatched row is never run
 * again). `person` says whether a person runs the command. Hold is the person's answer: a held row is reopened only
 * for a person who also gives `hold`, their signed approval for exactly that row (failoverHoldRequest), which is spent
 * in the same transaction. Otherwise it is not reopened (null) and stays as the person left it.
 */
export function reopenFailover(db: Db, mission_id: string, now: number, person: boolean, hold: HoldChange | null = null): FailoverRow | null {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return null;
  return tx(db, () => {
    const newest = stmt(db, `SELECT ${COLS} FROM failovers WHERE mission_id = ? AND created_at > ? ORDER BY created_at DESC, failover_id DESC LIMIT 1`).get(mission_id, now - PENDING_TTL_MS) as Raw | undefined;
    if (!newest) return null;
    const last = toRow(newest);
    if (last.status === "prompted") return last;
    if (last.status === "dispatched") return null;
    if (last.status === "held" && (person !== true || !spendHoldChange(db, last, hold, now))) return null;
    return insertRow(db, { mission_id, session_id: last.session_id, from_harness: last.from_harness, to_harness: last.to_harness, reason: last.reason, status: "prompted", note: null, decided_at: null }, now);
  });
}

// ---- decide ---------------------------------------------------------------------------------------------------------

/** A note with who asked at its end, for a row an agent's shell switched (the note is cut first so the end is kept). */
const agentNote = (note: string): string => `${line(note, NOTE_MAX - AGENT_SHELL_NOTE.length - 1)} ${AGENT_SHELL_NOTE}`;

/**
 * Close a prompted row. False when it was no longer prompted (someone else decided first). `by` null: an agent's shell.
 * The prompt's notices are acknowledged in the same transaction, on whatever surface the answer came from (a terminal,
 * the phone, the automatic switch): the question is answered, so it leaves the badge and the open alerts, and a
 * prompt still queued is not shown after the fact. The notice of what happened is queued later and is a new one.
 */
function close(db: Db, failover_id: string, status: FailoverStatus, to: string | null, d: { by: FailoverDecider | null; via: FailoverVia | null }, note: string, now: number): boolean {
  return tx(db, () => {
    const r = stmt(db,
      `UPDATE failovers SET status = ?, to_harness = COALESCE(?, to_harness), decided_by = ?, decided_via = ?, note = ?, decided_at = ?
        WHERE failover_id = ? AND status = 'prompted'`,
    ).run(status, to, d.by, d.via, d.by === null ? agentNote(note) : line(note, NOTE_MAX), now, failover_id);
    if (Number(r.changes) === 0) return false;
    ackNotifications(db, { action_id: failover_id }, now);
    return true;
  });
}

/**
 * Answer a prompt. Idempotent: the row leaves `prompted` in one UPDATE ... WHERE status = 'prompted', and a call that
 * finds it already decided returns it as it is, so a double tap, or an automatic and a remote decision at the same
 * moment, can never hand the task over twice.
 *
 *   hold      -> held
 *   failover  -> the target is `d.to`, else the one the prompt named, else the first healthy harness on the ladder;
 *                none: no_target. A row whose mission is gone: failed, with a note that says to run `align handoff`.
 *                `dispatch` null (active push is off here): failed, with the command to run in a terminal. Else the
 *                mission's handoff is built (materializeHandoff) and the task goes through `dispatch`: dispatched
 *                with the delivery note, or failed with the reason.
 *
 * Throws FailoverError, before anything is written, for an unknown row, a `to` that is no harness or is the harness
 * that stopped, an unknown `by` or `via`, a `via` on a decision that did not come by a remote, or a hold from an
 * agent's shell.
 */
export async function decideFailover(db: Db, failover_id: string, d: FailoverDecision, dispatch: FailoverDispatch | null, now: number): Promise<FailoverRow> {
  const row = getFailover(db, failover_id);
  if (!row) throw new FailoverError("unknown_failover", "No such failover.");
  if (!d || (d.decision !== "failover" && d.decision !== "hold")) throw new FailoverError("invalid_decision", "A failover decision is failover or hold.");
  if (!DECIDERS.has(d.by)) throw new FailoverError("invalid_decision", "A failover decision needs to say who decided.");
  const via = d.via ?? null;
  if (via !== null && !VIAS.has(via)) throw new FailoverError("invalid_decision", "Unknown remote transport.");
  // The schema lets decided_via stand next to any decided_by; only a remote decision has a transport.
  if (via !== null && d.by !== "human_remote") throw new FailoverError("invalid_decision", "Only a decision made on a remote names a transport.");
  const agent = d.by === "agent_cli";
  if (agent && d.decision === "hold") throw new FailoverError("invalid_decision", "Only a person can answer Hold.");
  if (row.status !== "prompted") return row;
  const decided: { by: FailoverDecider | null; via: FailoverVia | null } = { by: d.by === "agent_cli" ? null : d.by, via };
  const after = (): FailoverRow => getFailover(db, failover_id)!;

  if (d.decision === "hold") {
    close(db, failover_id, "held", null, decided, `Held. ${harnessLabel(row.from_harness)} stays on this mission.`, now);
    return after();
  }

  const asked = typeof d.to === "string" && d.to ? targetOf(row, d.to) : null;
  const to = asked ?? row.to_harness ?? firstHealthy(pickTarget(db, row.from_harness, ladderFor(db, row.mission_id), now, () => null));
  if (!to) {
    close(db, failover_id, "no_target", null, decided, noTargetText(row.from_harness, row.reason), now);
    return after();
  }
  const mission = row.mission_id && MISSION_ID.test(row.mission_id) && stmt(db, "SELECT 1 FROM missions WHERE mission_id = ?").get(row.mission_id) ? row.mission_id : null;
  if (!mission) {
    close(db, failover_id, "failed", to, decided, noMissionNote(to), now);
    return after();
  }
  if (!dispatch) {
    close(db, failover_id, "failed", to, decided, needsPushNote(mission, to), now);
    return after();
  }
  // Claim the row before any await: from here on no other call can decide it.
  const label = harnessLabel(to);
  if (!close(db, failover_id, "dispatched", to, decided, `Switching to ${label}.`, now)) return after();

  let outcome: { ok: boolean; note: string; session_id: string | null };
  try {
    // Built now, so the worker reads the state the stopped harness left (the work packet carries it).
    materializeHandoff(db, mission, now);
    outcome = await dispatch(db, { mission_id: mission, harness: to, task: row.reason === "overload" ? FAILOVER_TASK_OVERLOAD : FAILOVER_TASK, from_harness: row.from_harness, from_session_id: row.session_id }, now);
  } catch {
    outcome = { ok: false, note: `Align could not hand the mission to ${label} because of an internal error.`, session_id: null };
  }
  const note = sentence(outcome?.note, NOTE_MAX) || (outcome?.ok ? `Handed to ${label}.` : `The switch to ${label} did not work.`);
  stmt(db, "UPDATE failovers SET status = ?, note = ? WHERE failover_id = ? AND status = 'dispatched' AND decided_at = ?").run(outcome?.ok ? "dispatched" : "failed", agent ? agentNote(note) : note, failover_id, now);
  return after();
}

// ---- automatic switch -----------------------------------------------------------------------------------------------

/** Whether the mission's automatic switch is on. */
export function autoFailoverOn(db: Db, mission_id: string | null): boolean {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return false;
  const r = stmt(db, "SELECT auto_failover FROM missions WHERE mission_id = ?").get(mission_id) as { auto_failover: number } | undefined;
  return Number(r?.auto_failover) === 1;
}

/** The cli_override command of `align mission failover <id> --auto on` (D34), and what its confirmation is bound to. */
export const FAILOVER_AUTO_COMMAND = "failover_auto_on";
export const failoverAutoBinding = (mission_id: string): string => `${FAILOVER_AUTO_COMMAND}:${mission_id}`;

/** The SHA-256 an `--auto on` confirmation carries: this mission, automatic failover on. */
export function failoverAutoSha256(mission_id: string): string {
  return createHash("sha256").update(JSON.stringify({ v: 1, mission_id, auto_failover: true })).digest("hex");
}

/**
 * Verify on read (B10 rule 5): whether the person's signed approval stands behind this mission's automatic switch.
 * `missions.auto_failover` alone is a flag any program that can write the ledger can set, so a reader that acts on it
 * (the watchdog, before it switches with nobody asked) also needs the newest confirmation bound to
 * "failover_auto_on:<mission id>" to be a cli_override for exactly this mission that the pinned verifier accepts.
 * `--auto off` revokes it, so an earlier approval does not cover a flag set again later. False with no verifier.
 */
export function autoFailoverConfirmed(db: Db, verifier: ProofVerifier | null, mission_id: string | null): boolean {
  if (!verifier || typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return false;
  try {
    const id = newestBoundConfirmation(db, "cli_override", failoverAutoBinding(mission_id));
    if (!id) return false;
    const sha = failoverAutoSha256(mission_id);
    return confirmationCovers(db, verifier, id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === FAILOVER_AUTO_COMMAND && o.target === mission_id && o.sha256 === sha;
    });
  } catch {
    return false;
  }
}

/** The fault text when a mission's switch is on with no approval behind it: Align asks instead of switching. */
export const AUTO_FAILOVER_UNCONFIRMED_TEXT = "Automatic failover is marked on for a mission without your approval, so Align asks before it switches. Run align mission failover <mission id> --auto on to confirm it.";

/**
 * True only when the mission's automatic switch is on and no automatic decision reached a hand-over for it in the
 * last 6 hours. A hand-over that failed counts too: after one automatic attempt, the next stop within 6 hours asks the
 * person.
 * The flag alone is not the person's approval: a caller that switches on this answer also asks
 * autoFailoverConfirmed.
 */
export function autoFailoverDue(db: Db, mission_id: string | null, now: number): boolean {
  if (!autoFailoverOn(db, mission_id)) return false;
  const recent = stmt(db,
    "SELECT 1 FROM failovers WHERE mission_id = ? AND decided_by = 'auto' AND status IN ('dispatched','failed') AND decided_at > ? LIMIT 1",
  ).get(mission_id, now - AUTO_FAILOVER_SPACING_MS);
  return !recent;
}

/**
 * Turn a mission's automatic switch on or off. The caller (`align mission failover <id> --auto on|off`) has already
 * checked that a person asked for `on` (D34); no MCP tool and no socket route calls this. False for an unknown mission.
 */
export function setAutoFailover(db: Db, mission_id: string, on: boolean, now: number): boolean {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return false;
  if (typeof on !== "boolean") throw new TypeError("Automatic failover is on or off.");
  const r = stmt(db, "UPDATE missions SET auto_failover = ?, updated_at = MAX(updated_at, ?) WHERE mission_id = ?").run(on ? 1 : 0, now, mission_id);
  return Number(r.changes) > 0;
}

// ---- housekeeping ---------------------------------------------------------------------------------------------------

/**
 * Delete the rows whose last change (when the stop was recorded, or when it was answered) is before `before`. Returns
 * how many went. compactor.ts pruneMissionControl calls this with 90 days (PLAN B12): nothing reads a row that old
 * (the badge looks back 24 hours, the automatic switch 6 hours, a reopened stop 30 minutes).
 */
export function pruneFailovers(db: Db, before: number): number {
  if (!Number.isFinite(before)) return 0;
  return Number(stmt(db, "DELETE FROM failovers WHERE MAX(created_at, COALESCE(decided_at, 0)) < ?").run(Math.floor(before)).changes);
}

/** Input passed to a Baton relay runner when a usage/rate-limit failover switches harnesses. */
export interface BatonFailoverInput {
  readonly mission_id: string;
  readonly harness: string;
  readonly task: string;
  readonly from_harness: string;
  readonly from_session_id: string | null;
}

/** Result returned by a Baton relay runner back into `decideFailover`. */
export interface BatonFailoverOutcome {
  readonly ok: boolean;
  readonly note: string;
  readonly session_id: string | null;
  readonly launch_id?: string | null;
}

/** Adapter port connecting `engine/failover.ts` to the Baton relay engine without importing subprocess modules here. */
export type BatonFailoverRunner = (db: Db, input: BatonFailoverInput, now: number) => Promise<BatonFailoverOutcome>;

/**
 * Wrap a Baton relay runner as a `FailoverDispatch` for `decideFailover`. Keeps `engine/failover.ts` pure (no
 * subprocess imports) while ensuring a usage or rate-limit failover hands the mission and lane cleanly to the next
 * harness with its verified handoff packet.
 */
export function batonFailoverDispatch(runner: BatonFailoverRunner): FailoverDispatch {
  return async (db, req, now) => {
    const out = await runner(
      db,
      {
        mission_id: req.mission_id,
        harness: req.harness,
        task: req.task,
        from_harness: req.from_harness,
        from_session_id: req.from_session_id ?? null,
      },
      now,
    );
    return {
      ok: Boolean(out?.ok),
      note: sentence(out?.note, NOTE_MAX) || (out?.ok ? `Passed baton to ${harnessLabel(req.harness)}.` : `Could not pass baton to ${harnessLabel(req.harness)}.`),
      session_id: out?.session_id ?? null,
    };
  };
}

/**
 * Decide a prompted failover using the Baton relay path (`batonFailoverDispatch`).
 */
export async function relayFailover(
  db: Db,
  failover_id: string,
  d: FailoverDecision,
  runner: BatonFailoverRunner,
  now: number,
): Promise<FailoverRow> {
  return decideFailover(db, failover_id, d, batonFailoverDispatch(runner), now);
}

// ---- notices --------------------------------------------------------------------------------------------------------

/**
 * What a prompt's buttons are bound to: the row and the harness it would switch to. A remote decision checks its
 * token's hash against this for the row as it is now, so a card for another target cannot decide this one.
 */
export function failoverPayloadSha256(row: FailoverRow, to: string | null): string {
  const what = canonicalJson({
    v: 1, kind: "failover", failover_id: row.failover_id, mission_id: row.mission_id, session_id: row.session_id,
    from_harness: row.from_harness, to_harness: to, reason: row.reason,
  });
  return createHash("sha256").update(what).digest("hex");
}

function missionWords(missionTitle: string | null): string {
  const t = line(missionTitle, TITLE_MAX).replace(/[.]+$/, "");
  return t ? `Mission: ${t}.` : "";
}

/**
 * The prompt for a row that waits for an answer: "<Harness> reached its usage limit", the mission, when the limit
 * resets, the harness that is available, a Switch button and a Hold button (the card's `deny`), and as its last line
 * the command that switches from a terminal. `to` is the harness to name; left null, the one stored on the row. A row
 * that no longer waits gets its result notice instead (failoverNotice), so a caller can always send what this returns.
 */
export function failoverCard(row: FailoverRow, missionTitle: string | null, to: string | null): NotifyInput {
  const target = normalizeHarness(to ?? row.to_harness);
  if (row.status !== "prompted" || !row.mission_id) return failoverNotice(row, missionTitle, target);
  const from = harnessLabel(row.from_harness);
  const first = [missionWords(missionTitle), sentence(row.note, DETAIL_MAX), target ? `${harnessLabel(target)} is available.` : ""].filter(Boolean).join(" ");
  const body = [first, `To switch, run: align mission failover ${row.mission_id} --to ${harnessArg(target)}`].filter(Boolean).join("\n");
  return {
    dedupe_key: `fo:${row.failover_id}`,
    source_type: "failover",
    severity: "high",
    title: `${from} ${stopWords(row.reason)}`,
    body,
    mission_id: row.mission_id,
    action_id: row.failover_id,
    card: target
      ? {
        action_kind: "failover", action_id: row.failover_id, payload_sha256: failoverPayloadSha256(row, target),
        buttons: [{ id: "failover", label: `Switch to ${harnessLabel(target)}` }, { id: "deny", label: "Hold" }],
        checks: [],
      }
      : null,
  };
}

/**
 * The notice for a row in whatever state it is in: the prompt card while it waits (failoverCard), else what happened:
 * switched and how the task was delivered, could not switch and what to run, nowhere to go, or held. `to` names the
 * available harness for a row that has none stored (a stop with no mission).
 */
export function failoverNotice(row: FailoverRow, missionTitle: string | null, to: string | null = null): NotifyInput {
  if (row.status === "prompted" && row.mission_id) return failoverCard(row, missionTitle, to);
  const from = harnessLabel(row.from_harness);
  const target = row.to_harness ?? normalizeHarness(to);
  const stopped = `${from} ${stopWords(row.reason)}`;
  const base = { dedupe_key: `fo:${row.failover_id}:${row.status}`, source_type: "failover" as const, mission_id: row.mission_id, action_id: row.failover_id };
  const words = (...parts: (string | null)[]): string => parts.filter(Boolean).join(" ");
  switch (row.status) {
    case "dispatched":
      return { ...base, severity: "high", title: `${stopped}. Align switched to ${harnessLabel(target)}.`, body: words(missionWords(missionTitle), sentence(row.note, NOTE_MAX)) };
    case "held":
      return { ...base, severity: "low", title: `${stopped}. The switch was held.`, body: words(missionWords(missionTitle), sentence(row.note, NOTE_MAX)) };
    case "no_target":
      return { ...base, severity: "high", title: stopped, body: words(missionWords(missionTitle), sentence(row.note, NOTE_MAX) || noTargetText(row.from_harness, row.reason)) };
    case "failed":
      return {
        ...base, severity: "high",
        title: row.mission_id ? `${stopped}. Align could not switch${target ? ` to ${harnessLabel(target)}` : ""}.` : stopped,
        body: words(missionWords(missionTitle), row.mission_id || !target ? sentence(row.note, NOTE_MAX) : sentence(row.note, NOTE_MAX).replace(NO_MISSION_OTHER_APP, harnessLabel(target))),
      };
    default:
      // A prompted row with no mission (openFailover never leaves one): say what the person can do.
      return { ...base, severity: "high", title: stopped, body: words(sentence(row.note, DETAIL_MAX), noMissionNote(target)) };
  }
}
