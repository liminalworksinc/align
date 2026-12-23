// The one path that loosens a lock (PLAN B10 rule 4, D3, D34): a Mission Pass, a relaxed scope mode, a removed
// boundary, an approved held send, or resuming the fleet. Every surface (the CLI through confirmCli, the phone in PR 5,
// /ui in PR 6) first records the person's signed confirmation (engine/confirm.ts recordConfirmation), then calls
// applyRelaxAction with its id. applyRelaxAction checks in one transaction that the confirmation is the person's
// decision for exactly this change (relaxWhat), from the actor and channel the surface names, fresh, and verified by
// the approval key; spends it on the changed row (bindConfirmation, single use); then routes to the engine function
// that writes the row. A route that refuses rolls the whole transaction back, the spent confirmation included.
//
// callOff, resumeAll (engine/fleet.ts), grantPass, applyModeRelax (engine/modes.ts), removeBoundary
// (engine/boundaries.ts) and approveActionRow (engine/actions.ts) are called from here only (a test checks every src
// file).
import { stmt, tx, type Db } from "../db/open.ts";
import { canonicalJson } from "../v3/canonical.ts";
import { approveActionRow, getAction, sendScreenOf } from "./actions.ts";
import { removeBoundary } from "./boundaries.ts";
import { bindConfirmation, confirmationCovers, RELAX_FRESH_MS, relaxWhat, type HumanActor, type ProofVerifier, type RelaxRequest, type RemoteKind } from "./confirm.ts";
import { callOff, callResumeIds, pausedByAllIds, pausedSetSha256, readFleet, resumeAll } from "./fleet.ts";
import { noteLockWrite, writeLockMirror } from "./lock-mirror.ts";
import { APPROVED_TTL_MS, MISSION_PASS_MAX_MS } from "./mc-thresholds.ts";
import { getMission, MISSION_ID } from "./missions.ts";
import { applyModeRelax, grantPass, modeRelaxBindId, type ModeRelaxPlan } from "./modes.ts";
import { stripUnsafeText } from "./text-checks.ts";

export type RelaxAction =
  | { kind: "mission_pass"; mission_id: string; until: number }
  | { kind: "mode_relax"; plan: ModeRelaxPlan }
  | { kind: "boundary_remove"; boundary_id: string }
  | { kind: "action_approve"; action_id: string; payload_sha256: string }
  | { kind: "fleet_resume"; scope: "call_off" | "resume_all" };

export type RelaxResult = { ok: true; summary: string; wake_message_ids: string[] } | { ok: false; status: 403 | 404 | 409; error: string };

export interface RelaxBy {
  confirmation_id: string;
  actor: HumanActor;
  via: RemoteKind | null;
}

/** A refusal thrown inside the transaction so everything it wrote (the binding first) rolls back. */
class RelaxRefused extends Error {
  readonly status: 403 | 404 | 409;
  readonly error: string;
  constructor(status: 403 | 404 | 409, error: string) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

const refuse = (status: 403 | 404 | 409, error: string): never => {
  throw new RelaxRefused(status, error);
};

/** Text from the ledger shown in a question to the person: one line, quotes made plain, clipped. */
function shown(s: unknown, n: number): string {
  const t = stripUnsafeText(String(s ?? ""), false).replace(/["“”]/g, "'").trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

const hoursText = (ms: number): string => {
  const h = ms / 3_600_000;
  if (h >= 1) {
    const n = Math.round(h);
    return `${n} hour${n === 1 ? "" : "s"}`;
  }
  const m = Math.max(1, Math.round(ms / 60_000));
  return `${m} minute${m === 1 ? "" : "s"}`;
};

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The ids pause-all paused that are still paused by it, sorted: what `resume_all` is approved for. */
function pausedByAll(db: Db): string[] {
  return pausedByAllIds(db);
}

/** sha256 (hex) of the canonical JSON list of the sorted ids pause-all still holds. */
export function pausedAllSha256(db: Db): string {
  return pausedSetSha256(pausedByAllIds(db));
}

function missionPassChecks(a: { mission_id: string; until: number }, now: number): void {
  if (typeof a.mission_id !== "string" || !MISSION_ID.test(a.mission_id)) refuse(404, "No mission with that id.");
  if (!Number.isSafeInteger(a.until) || a.until <= now) refuse(409, "A Mission Pass must end in the future.");
  if (a.until - now > MISSION_PASS_MAX_MS) refuse(409, `A Mission Pass lasts at most ${MISSION_PASS_MAX_MS / 3_600_000} hours.`);
}

/** The `what` a confirmation for this action must sign, read from the ledger as it is now. Throws RelaxRefused. */
function whatFor(db: Db, a: RelaxAction, now: number): string {
  switch (a?.kind) {
    case "mission_pass":
      missionPassChecks(a, now);
      return relaxWhat("mission_pass", { mission_id: a.mission_id, until: a.until });
    case "mode_relax": {
      if (!a.plan || !Array.isArray(a.plan.end)) return refuse(409, "The lock change is not valid.");
      try {
        return relaxWhat("mode_relax", { end: a.plan.end, insert: a.plan.insert ?? null });
      } catch {
        return refuse(409, "The lock change is not valid.");
      }
    }
    case "boundary_remove":
      if (typeof a.boundary_id !== "string" || !a.boundary_id) refuse(404, "No boundary with that id.");
      return relaxWhat("boundary_remove", { boundary_id: a.boundary_id });
    case "action_approve":
      if (typeof a.action_id !== "string" || !a.action_id || typeof a.payload_sha256 !== "string" || !a.payload_sha256) refuse(404, "No held send with that id.");
      return relaxWhat("action_approve", { action_id: a.action_id, payload_sha256: a.payload_sha256 });
    case "fleet_resume": {
      if (a.scope === "call_off") {
        const f = readFleet(db);
        if (!f.on_a_call || f.since === null) return refuse(409, "No call is on.");
        return relaxWhat("fleet_resume", { scope: "call_off", since: f.since });
      }
      if (a.scope === "resume_all") return relaxWhat("fleet_resume", { scope: "resume_all", paused_sha256: pausedAllSha256(db) });
      return refuse(409, "Unknown fleet action.");
    }
    default:
      return refuse(409, "Unknown change.");
  }
}

/** The row id a confirmation is spent on (bindConfirmation). */
function bindIdFor(a: RelaxAction): string {
  switch (a.kind) {
    case "mission_pass":
      return a.mission_id;
    case "mode_relax":
      return modeRelaxBindId(a.plan);
    case "boundary_remove":
      return a.boundary_id;
    case "action_approve":
      return a.action_id;
    case "fleet_resume":
      return `fleet:${a.scope}`;
  }
}

/**
 * The request the person confirms for an action: `what` exactly as relaxWhat gives it for the ledger as it is now, and
 * a plain question (the approval window adds "Approve only what you started." itself). For example: "Let agents work on
 * relay-refactor without asking for 24 hours?". Throws an Error with a plain message when the action names nothing that
 * can be loosened (an unknown mission, boundary or held send, a pass longer than MISSION_PASS_MAX_MS, no call on).
 */
export function relaxRequestFor(db: Db, a: RelaxAction, now: number): RelaxRequest {
  let what: string;
  try {
    what = whatFor(db, a, now);
  } catch (err) {
    throw new Error(err instanceof RelaxRefused ? err.error : (err as Error).message);
  }
  switch (a.kind) {
    case "mission_pass": {
      const m = getMission(db, a.mission_id);
      if (!m) throw new Error("No mission with that id.");
      return { kind: a.kind, what, statement: `Let agents work on ${shown(m.title, 60) || a.mission_id} without asking for ${hoursText(a.until - now)}?` };
    }
    case "mode_relax":
      if (typeof a.plan.statement !== "string" || !a.plan.statement || a.plan.what !== what) throw new Error("The lock change is not valid.");
      return { kind: a.kind, what, statement: a.plan.statement };
    case "boundary_remove": {
      const b = stmt(db, "SELECT kind FROM permanent_boundaries WHERE boundary_id = ?").get(a.boundary_id) as { kind: string } | undefined;
      if (!b) throw new Error("No boundary with that id.");
      return { kind: a.kind, what, statement: `Remove the boundary ${shown(b.kind, 40).replace(/_/g, " ")} (${shown(a.boundary_id, 40)}), so agents are no longer held by it?` };
    }
    case "action_approve": {
      const r = getAction(db, a.action_id);
      if (!r) throw new Error("No held send with that id.");
      if (r.payload_sha256 !== a.payload_sha256) throw new Error("The approval is for different content than the held send.");
      // Every recipient the row holds (at most 300 characters; a send whose list did not fit, or a saved draft sent by
      // its id, was never held: actions.ts holdRefusal), so the person signs for exactly the recipients they read.
      const to = shown(r.recipient_or_target, 320);
      const about = r.subject_or_summary ? `, "${shown(r.subject_or_summary, 60)}"` : "";
      // Every part of the send, as the approval binds it (send-seal.ts); its values are already in quotes and escaped.
      const screen = sendScreenOf(r);
      const sends = screen === null ? "" : `\n\nWhat it sends:\n${screen}`;
      return { kind: a.kind, what, statement: `Approve the held ${shown(r.channel, 20)} ${shown(r.operation, 30)} to ${to}${about} (${r.action_id}), once?${sends}` };
    }
    case "fleet_resume": {
      if (a.scope === "call_off") {
        // The sessions callOff resumes: not a session paused again by hand during the call, nor one that is gone.
        const n = callResumeIds(db).resume.length;
        return { kind: a.kind, what, statement: `End the call and resume the ${n} session${n === 1 ? "" : "s"} it paused?` };
      }
      const n = pausedByAll(db).length;
      return { kind: a.kind, what, statement: `Resume the ${n} session${n === 1 ? "" : "s"} paused with pause-all?` };
    }
  }
}

/**
 * Run fn atomically: in its own transaction, or, when the caller already holds one, inside a savepoint, so a refusal
 * thrown by fn undoes fn's writes either way (tx() alone nests flat and would leave them to the caller's commit).
 */
function atomic<T>(db: Db, fn: () => T): T {
  if (!db.isTransaction) return tx(db, fn);
  db.exec("SAVEPOINT align_relax");
  try {
    const out = fn();
    db.exec("RELEASE align_relax");
    return out;
  } catch (err) {
    db.exec("ROLLBACK TO align_relax");
    db.exec("RELEASE align_relax");
    throw err;
  }
}

/**
 * Loosen one lock with the person's confirmation (B10 rule 4), all in one transaction: the confirmation exists, is of
 * the action's kind, names exactly relaxWhat(...) for the ledger as it is now, came from `by.actor` over `by.via`, was
 * decided at most RELAX_FRESH_MS ago, and the verifier accepts its signature; it is bound to the changed row (single
 * use: a confirmation already spent, on this row or another, is refused); then the write: grantPass, applyModeRelax,
 * removeBoundary, approveActionRow, or callOff/resumeAll. Rows record by.actor, by.via and by.confirmation_id (and the
 * confirmation's approval method). 404 for an unknown target, 403 when the proof does not verify, 409 for anything
 * else that does not fit; nothing is written then. `wake_message_ids` lists the messages a fleet resume queued, for
 * the caller to wake. After a change commits it rewrites the lock mirror of `home` (engine/lock-mirror.ts); called
 * inside an open transaction it only counts the write, and the caller rewrites the mirror once it commits.
 */
export function applyRelaxAction(db: Db, home: string | null, verifier: ProofVerifier, a: RelaxAction, by: RelaxBy, now: number): RelaxResult {
  try {
    const outer = db.isTransaction;
    const r = atomic(db, () => apply(db, home, verifier, a, by, now));
    if (r.ok) {
      if (home && !outer) writeLockMirror(db, home, verifier, now);
      else noteLockWrite();
    }
    return r;
  } catch (err) {
    if (err instanceof RelaxRefused) return { ok: false, status: err.status, error: err.error };
    throw err;
  }
}

const HUMAN: ReadonlySet<string> = new Set<HumanActor>(["human_cli", "human_ui", "human_remote"]);
const REMOTES: ReadonlySet<string> = new Set<RemoteKind>(["slack", "teams", "telegram"]);

function apply(db: Db, home: string | null, verifier: ProofVerifier, a: RelaxAction, by: RelaxBy, now: number): RelaxResult {
  if (!Number.isSafeInteger(now)) refuse(409, "Loosening a lock needs the current time.");
  if (!by || !HUMAN.has(by.actor)) refuse(409, "Only a person can loosen a lock.");
  const via = by.via ?? null;
  if (via !== null && (by.actor !== "human_remote" || !REMOTES.has(via))) refuse(409, "Only a remote approval names the channel it came from.");
  const what = whatFor(db, a, now);
  const c = stmt(db, "SELECT kind, what, actor, via, decided_at, bound_to FROM human_confirmations WHERE confirmation_id = ?").get(
    typeof by.confirmation_id === "string" ? by.confirmation_id : "",
  ) as { kind: string; what: string; actor: string; via: string | null; decided_at: number; bound_to: string | null } | undefined;
  if (!c) return refuse(409, "No approval with that id.");
  if (c.kind !== a.kind || c.what !== what) {
    if (a.kind === "fleet_resume" && c.kind === a.kind) refuse(409, "The sessions this would resume changed since you approved. Approve again.");
    refuse(409, "The approval does not match this change.");
  }
  if (c.actor !== by.actor || (c.via ?? null) !== via) refuse(409, "The approval does not match this change.");
  const decided = Number(c.decided_at);
  if (!Number.isFinite(decided) || now - decided > RELAX_FRESH_MS) refuse(409, "That approval is too old to use. Approve again.");
  if (!confirmationCovers(db, verifier, by.confirmation_id, a.kind, (w) => canonicalJson(w) === what)) {
    refuse(403, "The approval did not verify for this change, so nothing changed.");
  }
  // Single use: a confirmation already spent, on any row (this one included), is refused here, before any engine
  // write. The fleet bind ids name the action, not the call or the paused set, so a spent call-off or resume-all
  // approval would otherwise pass again when the same call or the same pause-all set comes back within the fresh window.
  if (c.bound_to !== null || !bindConfirmation(db, by.confirmation_id, bindIdFor(a), now)) refuse(409, "That approval was already used.");
  const who: RelaxBy = { confirmation_id: by.confirmation_id, actor: by.actor, via };
  switch (a.kind) {
    case "mission_pass": {
      const r = grantPass(db, verifier, a.mission_id, a.until, who, now);
      if (!r.ok) return refuse(r.status, r.error);
      const m = getMission(db, a.mission_id);
      return { ok: true, summary: `Mission Pass on for ${shown(m?.title, 60) || a.mission_id} until ${utc(r.until)}.`, wake_message_ids: [] };
    }
    case "mode_relax": {
      const r = applyModeRelax(db, verifier, a.plan, who, now);
      if (!r.ok) return refuse(r.status, r.error);
      const ended = r.ended.length ? `Ended ${r.ended.length} lock${r.ended.length === 1 ? "" : "s"}` : "";
      const set = r.inserted ? `${ended ? "; set" : "Set"} ${r.inserted.scope} to ${r.inserted.mode.replace(/_/g, " ")} (${r.inserted.mode_id})` : "";
      return { ok: true, summary: `${ended}${set}.`, wake_message_ids: [] };
    }
    case "boundary_remove": {
      const r = removeBoundary(db, verifier, a.boundary_id, who, now);
      if (!r.ok) return refuse(r.status, r.error);
      return { ok: true, summary: `Boundary ${r.row.boundary_id} removed.`, wake_message_ids: [] };
    }
    case "action_approve": {
      const r = approveActionRow(db, a.action_id, a.payload_sha256, who, now);
      if (!r.ok) return refuse(r.status, r.error);
      return {
        ok: true,
        summary: `Approved ${r.row.action_id}: the same call is allowed once in the next ${Math.round(APPROVED_TTL_MS / 60_000)} minutes.`,
        wake_message_ids: [],
      };
    }
    case "fleet_resume": {
      if (a.scope === "call_off") {
        const r = callOff(db, home, now);
        return {
          ok: true,
          summary: `Call ended; resumed ${r.resumed.length} session${r.resumed.length === 1 ? "" : "s"}${r.kept.length ? `, ${r.kept.length} kept paused` : ""}.`,
          wake_message_ids: r.messages.map((m) => m.message_id),
        };
      }
      const r = resumeAll(db, home, now);
      return { ok: true, summary: `Resumed ${r.resumed.length} session${r.resumed.length === 1 ? "" : "s"}.`, wake_message_ids: r.messages.map((m) => m.message_id) };
    }
  }
}
