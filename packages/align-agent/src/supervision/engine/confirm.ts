// The person proof chain (PLAN B10, D3, D14). Anything that loosens what agents may do (a Mission Pass, a relaxed
// mode, a removed boundary, an approved send, resuming the fleet, a guarded CLI command) needs a signed confirmation
// from the person's approval key. The proof is checked twice: when it is recorded here, and every time a reader relies
// on it (confirmationCovers). A row inserted or edited with sqlite3 that claims a relaxation without a valid signature
// is ignored by every reader.
//
// This file holds the core: the shared types, the exact text a proof covers (relaxWhat), recording, single-use
// binding, verify-on-read, the CLI helper, and the production approval port and verifier over Mission Control's own
// approval key (v3ApprovalPort, v3ProofVerifier, D32: the key and its signed decisions live in
// <supervision home>/approvals/, never in <supervision home>/v3, whose existence arms the v3 gate). engine/relax.ts is
// added separately.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_ENV_MARKERS } from "../../hooks/siblings.ts";
import { stmt, tx, type Db } from "../db/open.ts";
import { McStop, PERSON_ONLY_HINT, requirePersonFor } from "../mc-person.ts";
import { alignHome } from "../paths.ts";
import { canonicalJson } from "../v3/canonical.ts";
import { currentEnrollment, decisionCovers, type Enrollment } from "../v3/rules.ts";
import { readSoftwareKeyFile, SOFTWARE_KEY_FILENAME } from "../v3/tty-helper.ts";
import type { HelperOutcome, HelperPort, RefusalCode, V3Config } from "../v3/types.ts";

// ---- Shared types (B2, B10) ----------------------------------------------------------------------------------------

export type HumanActor = "human_cli" | "human_ui" | "human_remote";
export type AgentActor = "agent_mcp" | "agent_cli";
export type Actor = HumanActor | AgentActor | "auto_policy";
export type RemoteKind = "slack" | "teams" | "telegram";
export type ApprovalMethod = "touch_id" | "tty_ed25519" | "remote_token";

export type RelaxKind = "mission_pass" | "mode_relax" | "boundary_remove" | "action_approve" | "fleet_resume" | "cli_override";
export type CliOverrideCommand = "mission_enable" | "lane_land_unverified" | "lane_land_locked" | "lane_drop_force" | "clean_caches" | "clean_archive"
  | "update_post_pr" | "audit_post_pr" | "remote_setup" | "failover_auto_on" | "verify_cmd_set" | "supervise_uninstall"
  | "supervise_rollback_legacy" | "supervise_install_change" | "budget_resume" | "watch_auto_heal" | "watch_cancel" | "failover_reopen_held";
export interface RelaxRequest { readonly kind: RelaxKind; readonly what: string; readonly statement: string }
export interface ConfirmedRelax { readonly method: ApprovalMethod; readonly payload: string; readonly signature: string; readonly decided_at: number }
export type ConfirmRefusal = "not_person" | "not_enrolled" | "unsupported_platform" | "cancelled" | "expired" | "invalid" | "helper_outdated";
export interface ApprovalPort { readonly platform: NodeJS.Platform; confirm(req: RelaxRequest): Promise<ConfirmedRelax | { readonly refused: ConfirmRefusal }> }
export interface ProofVerifier { covers(what: string, proof: { readonly payload: string; readonly signature: string }): boolean; deviceId(): string | null }

// Mode shapes (modes.ts imports and re-exports these; they live here because relaxWhat("mode_relax") signs a draft).
export type ScopeLevel = "session" | "mission" | "workstream" | "repo";
export type ModeName = "design_only" | "draft_only" | "gated" | "unrestricted";
export interface ModeDraft {
  mode_id: string;
  scope: ScopeLevel;
  target_id: string;
  mode: ModeName;
  allow_docs: 0 | 1;
  protect_main: 0 | 1;
  expires_at: number | null;
}

/** A confirmation is recorded only while its decision is at most this old (or this far ahead on a skewed clock). */
export const RELAX_FRESH_MS = 120_000;

const RELAX_KINDS: ReadonlySet<string> = new Set<RelaxKind>(["mission_pass", "mode_relax", "boundary_remove", "action_approve", "fleet_resume", "cli_override"]);
const HUMAN_ACTORS: ReadonlySet<string> = new Set<HumanActor>(["human_cli", "human_ui", "human_remote"]);
const METHODS: ReadonlySet<string> = new Set<ApprovalMethod>(["touch_id", "tty_ed25519", "remote_token"]);
const REMOTES: ReadonlySet<string> = new Set<RemoteKind>(["slack", "teams", "telegram"]);

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

// ---- What a proof covers -------------------------------------------------------------------------------------------

/**
 * The exact text a confirmation signs: canonical JSON of the kind and the fields that say what is loosened, so a
 * proof for one mission, row, boundary, send or command can never be used for another. Integers only; throws a
 * TypeError (from canonicalJson) on anything else, a fractional `until` included.
 */
export function relaxWhat(kind: "mission_pass", a: { mission_id: string; until: number }): string;
export function relaxWhat(kind: "mode_relax", a: { end: readonly string[]; insert: ModeDraft | null }): string;
export function relaxWhat(kind: "boundary_remove", a: { boundary_id: string }): string;
export function relaxWhat(kind: "action_approve", a: { action_id: string; payload_sha256: string }): string;
export function relaxWhat(kind: "fleet_resume", a: { scope: "call_off"; since: number } | { scope: "resume_all"; paused_sha256: string }): string;
export function relaxWhat(kind: "cli_override", a: { command: CliOverrideCommand; target: string; sha256: string }): string;
export function relaxWhat(kind: RelaxKind, a: Record<string, unknown>): string {
  const str = (v: unknown, name: string): string => {
    if (typeof v !== "string" || !v) throw new TypeError(`relaxWhat(${kind}): ${name} must be a non-empty string`);
    return v;
  };
  switch (kind) {
    case "mission_pass":
      return canonicalJson({ v: 1, kind, mission_id: str(a.mission_id, "mission_id"), until: a.until });
    case "mode_relax": {
      if (!Array.isArray(a.end)) throw new TypeError("relaxWhat(mode_relax): end must be a list of mode ids");
      const end = [...new Set((a.end as unknown[]).map((id) => str(id, "end[]")))].sort();
      const d = a.insert as ModeDraft | null;
      const insert = d === null || d === undefined ? null : {
        mode_id: str(d.mode_id, "insert.mode_id"),
        scope: str(d.scope, "insert.scope"),
        target_id: str(d.target_id, "insert.target_id"),
        mode: str(d.mode, "insert.mode"),
        allow_docs: d.allow_docs,
        protect_main: d.protect_main,
        expires_at: d.expires_at,
      };
      if (!end.length && !insert) throw new TypeError("relaxWhat(mode_relax): nothing to end or insert");
      return canonicalJson({ v: 1, kind, end, insert });
    }
    case "boundary_remove":
      return canonicalJson({ v: 1, kind, boundary_id: str(a.boundary_id, "boundary_id") });
    case "action_approve":
      return canonicalJson({ v: 1, kind, action_id: str(a.action_id, "action_id"), payload_sha256: str(a.payload_sha256, "payload_sha256") });
    case "fleet_resume":
      if (a.scope === "call_off") return canonicalJson({ v: 1, kind, scope: "call_off", since: a.since });
      if (a.scope === "resume_all") return canonicalJson({ v: 1, kind, scope: "resume_all", paused_sha256: str(a.paused_sha256, "paused_sha256") });
      throw new TypeError("relaxWhat(fleet_resume): scope must be call_off or resume_all");
    case "cli_override":
      return canonicalJson({ v: 1, kind, command: str(a.command, "command"), target: str(a.target, "target"), sha256: str(a.sha256, "sha256") });
    default:
      throw new TypeError(`relaxWhat: unknown kind ${String(kind)}`);
  }
}

/** The parsed `what` when it is canonical JSON of an object of this kind, else null. */
function parseWhat(what: string, kind: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(what);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if ((parsed as { kind?: unknown }).kind !== kind) return null;
    return canonicalJson(parsed) === what ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---- Recording, binding and reading --------------------------------------------------------------------------------

function safeCovers(verifier: ProofVerifier, what: string, proof: { payload: string; signature: string }): boolean {
  try {
    return verifier.covers(what, proof) === true;
  } catch {
    return false;
  }
}

function safeDeviceId(verifier: ProofVerifier): string | null {
  try {
    const id = verifier.deviceId();
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Store a confirmation after checking it: a known kind, `what` in relaxWhat's form for that kind, a human actor with a
 * matching method (remote_token exactly for human_remote) and channel (only human_remote names one), a decision at
 * most RELAX_FRESH_MS old, a payload whose own decided_at agrees, a proof the verifier accepts for exactly `what`,
 * and a decision not recorded before. Returns "hc_" + 16 hex. Throws an Error naming the failed check otherwise, and
 * writes nothing then.
 */
export function recordConfirmation(db: Db, req: RelaxRequest, c: ConfirmedRelax, actor: HumanActor, via: RemoteKind | null, verifier: ProofVerifier, now: number): string {
  if (!req || !RELAX_KINDS.has(req.kind)) throw new Error(`Unknown confirmation kind: ${String(req?.kind)}`);
  if (typeof req.what !== "string" || !parseWhat(req.what, req.kind)) throw new Error("The confirmation does not say what it loosens in the expected form.");
  if (!HUMAN_ACTORS.has(actor)) throw new Error(`A confirmation comes from a person, not ${String(actor)}.`);
  if (!c || !METHODS.has(c.method)) throw new Error(`Unknown approval method: ${String(c?.method)}`);
  if ((actor === "human_remote") !== (c.method === "remote_token")) throw new Error("A remote token proves only a remote approval, and a remote approval needs one.");
  if (via !== null && (actor !== "human_remote" || !REMOTES.has(via))) throw new Error("Only a remote approval names the channel it came from.");
  if (typeof c.payload !== "string" || !c.payload || typeof c.signature !== "string" || !c.signature) throw new Error("The confirmation carries no signed decision.");
  if (!Number.isSafeInteger(c.decided_at) || !Number.isFinite(now)) throw new Error("The confirmation has no decision time.");
  if (Math.abs(now - c.decided_at) > RELAX_FRESH_MS) throw new Error("The confirmation is too old to use. Approve again.");
  // The freshness check reads decided_at outside the signature, so it must equal the one inside it. A payload that is
  // not JSON carries no decision time to compare; the verifier judges it.
  let signedAt: unknown;
  try {
    const signed: unknown = JSON.parse(c.payload);
    if (signed && typeof signed === "object" && "decided_at" in signed) signedAt = (signed as { decided_at: unknown }).decided_at;
  } catch {
    signedAt = undefined;
  }
  if (signedAt !== undefined && signedAt !== c.decided_at) throw new Error("The confirmation's decision time does not match its signed decision.");
  if (!safeCovers(verifier, req.what, { payload: c.payload, signature: c.signature })) throw new Error("The confirmation does not verify for this change.");

  return tx(db, () => {
    const seen = stmt(db, "SELECT 1 FROM human_confirmations WHERE decision_payload = ? OR decision_signature = ? LIMIT 1").get(c.payload, c.signature);
    if (seen) throw new Error("This approval was already used.");
    const id = `hc_${randomBytes(8).toString("hex")}`;
    stmt(
      db,
      `INSERT INTO human_confirmations (confirmation_id, kind, what, scope_sha256, actor, method, via, decision_payload, decision_signature, decided_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, req.kind, req.what, sha256(req.what), actor, c.method, via, c.payload, c.signature, c.decided_at, now);
    return id;
  });
}

/**
 * Spend a confirmation on one row (`bound_to`, such as a mode id or "<command>:<target>"). Single use: true only for
 * the call that binds it; false when it was already bound or does not exist.
 */
export function bindConfirmation(db: Db, confirmation_id: string, bound_to: string, now: number): boolean {
  if (typeof confirmation_id !== "string" || !confirmation_id || typeof bound_to !== "string" || !bound_to) return false;
  const r = stmt(db, "UPDATE human_confirmations SET bound_to = ?, bound_at = ? WHERE confirmation_id = ? AND bound_at IS NULL").run(bound_to, now, confirmation_id);
  return Number(r.changes) === 1;
}

/** The bound_to a revoked confirmation carries: REVOKED_PREFIX + the row it was spent on. */
export const REVOKED_PREFIX = "revoked:";

/**
 * Mark a spent confirmation as revoked (a tightening: no proof): its bound_to `bound_to` becomes
 * REVOKED_PREFIX + bound_to, so a reader that requires the confirmation bound to its own row (passUntil) no longer
 * accepts it, even when another program writes the row's proof id back. True when the row was bound to `bound_to`.
 */
export function revokeConfirmation(db: Db, confirmation_id: string, bound_to: string): boolean {
  if (typeof confirmation_id !== "string" || !confirmation_id || typeof bound_to !== "string" || !bound_to || bound_to.startsWith(REVOKED_PREFIX)) return false;
  const sig = stmt(db, "SELECT decision_signature FROM human_confirmations WHERE confirmation_id = ? AND bound_to = ?").get(confirmation_id, bound_to) as
    | { decision_signature: string }
    | undefined;
  const r = stmt(db, "UPDATE human_confirmations SET bound_to = ? WHERE confirmation_id = ? AND bound_to = ?").run(`${REVOKED_PREFIX}${bound_to}`, confirmation_id, bound_to);
  const done = Number(r.changes) === 1;
  if (done && sig) rememberRevoked(db, [sig.decision_signature]);
  return done;
}

// ---- Revoked decisions this process saw (D33) ------------------------------------------------------------------------

/**
 * The signatures of decisions this process saw revoked on each ledger connection. Revoking only rewrites bound_to, a
 * column any program running as the user can write back, and a copy of the row under another id carries the same
 * signed decision. A decision seen revoked stays revoked for the life of the connection: confirmationCovers refuses any
 * row carrying its signature, whatever its bound_to says now. align-d fills it from the ledger at start and after every
 * outside write (engine/lock-watch.ts), and revokeConfirmation adds what this process revokes itself.
 */
const REVOKED = new WeakMap<Db, Set<string>>();
const REVOKED_MAX = 50_000;

/** Remember these decisions (by signature) as revoked on this connection. Returns how many were new. */
export function rememberRevoked(db: Db, signatures: Iterable<string>): number {
  let set = REVOKED.get(db);
  let added = 0;
  for (const sig of signatures) {
    if (typeof sig !== "string" || !sig) continue;
    if (!set) REVOKED.set(db, (set = new Set()));
    if (set.has(sig)) continue;
    // Bounded, never cleared: past the bound a new revocation is still enforced by bound_to alone.
    if (set.size >= REVOKED_MAX) break;
    set.add(sig);
    added++;
  }
  return added;
}

/** The decision signatures this process saw revoked on this connection. */
export function revokedSignatures(db: Db): ReadonlySet<string> {
  return REVOKED.get(db) ?? new Set();
}

/** The time inside a signed decision payload (its `decided_at`, epoch ms), or null when it has none. Not verified. */
export function signedDecisionTime(payload: unknown): number | null {
  if (typeof payload !== "string") return null;
  try {
    const p: unknown = JSON.parse(payload);
    const at = p && typeof p === "object" ? (p as { decided_at?: unknown }).decided_at : undefined;
    return typeof at === "number" && Number.isSafeInteger(at) ? at : null;
  } catch {
    return null;
  }
}

/**
 * The SQL order "newest first" for confirmations: the decision time inside the signed payload, then bound_at,
 * created_at and id. bound_at and created_at are plain columns a program can rewrite; the signed time is not.
 */
export const NEWEST_DECISION_ORDER =
  "CASE WHEN json_valid(decision_payload) THEN json_extract(decision_payload, '$.decided_at') END DESC, bound_at DESC, created_at DESC, confirmation_id DESC";

/**
 * The newest confirmation of `kind` spent on `bound_to` (NEWEST_DECISION_ORDER: the signed decision time first; the
 * prune keeps the newest mission_enable binding by the same order), or null. A reader that requires its proof to be
 * this one refuses a superseded or revoked proof written back into a file the ledger does not own (the mission mode
 * switch).
 */
export function newestBoundConfirmation(db: Db, kind: RelaxKind, bound_to: string): string | null {
  if (typeof bound_to !== "string" || !bound_to) return null;
  const r = stmt(db,
    `SELECT confirmation_id FROM human_confirmations WHERE kind = ? AND bound_to = ? ORDER BY ${NEWEST_DECISION_ORDER} LIMIT 1`,
  ).get(kind, bound_to) as { confirmation_id: string } | undefined;
  return r?.confirmation_id ?? null;
}

/**
 * newestBoundConfirmation over every row whose bound_to starts with `prefix` (such as "remote_setup:", whatever the
 * channel): the newest decision of that command, or null. A reader that requires its proof to be this one refuses
 * an earlier setup written back into a file after the person replaced it with another.
 */
export function newestBoundConfirmationWithPrefix(db: Db, kind: RelaxKind, prefix: string): string | null {
  if (typeof prefix !== "string" || !prefix || prefix.startsWith(REVOKED_PREFIX)) return null;
  const r = stmt(db,
    `SELECT confirmation_id FROM human_confirmations WHERE kind = ? AND substr(bound_to, 1, ?) = ? ORDER BY ${NEWEST_DECISION_ORDER} LIMIT 1`,
  ).get(kind, prefix.length, prefix) as { confirmation_id: string } | undefined;
  return r?.confirmation_id ?? null;
}

/**
 * Revoke every confirmation of `kind` whose bound_to starts with `prefix`, except `keep` (revokeConfirmation for
 * each, so this process remembers them as revoked). Returns how many. For a command whose newest decision replaces
 * every earlier one (a new Slack setup), and for turning such a thing off.
 */
export function revokeBoundConfirmationsWithPrefix(db: Db, kind: RelaxKind, prefix: string, keep: string | null = null): number {
  if (typeof prefix !== "string" || !prefix || prefix.startsWith(REVOKED_PREFIX)) return 0;
  const rows = stmt(db, "SELECT confirmation_id, bound_to FROM human_confirmations WHERE kind = ? AND substr(bound_to, 1, ?) = ?").all(kind, prefix.length, prefix) as
    { confirmation_id: string; bound_to: string }[];
  let n = 0;
  for (const r of rows) if (r.confirmation_id !== keep && revokeConfirmation(db, r.confirmation_id, r.bound_to)) n++;
  return n;
}

/** Revoke every confirmation of `kind` spent on `bound_to` (revokeConfirmation for each). Returns how many. */
export function revokeBoundConfirmations(db: Db, kind: RelaxKind, bound_to: string): number {
  if (typeof bound_to !== "string" || !bound_to || bound_to.startsWith(REVOKED_PREFIX)) return 0;
  const ids = (stmt(db, "SELECT confirmation_id FROM human_confirmations WHERE kind = ? AND bound_to = ?").all(kind, bound_to) as { confirmation_id: string }[])
    .map((r) => r.confirmation_id);
  let n = 0;
  for (const id of ids) if (revokeConfirmation(db, id, bound_to)) n++;
  return n;
}

const VERIFIED = new WeakMap<ProofVerifier, Map<string, true>>();
const VERIFIED_MAX = 10_000;

/**
 * Verify on read: the confirmation exists, is of `kind`, its stored hash matches its `what`, `check` accepts the
 * parsed `what` (an object such as { v, kind, mission_id, until }; compare canonicalJson(what) with relaxWhat(...) to
 * match a string), the verifier accepts its signature for exactly that `what`, and this process never saw the same
 * decision revoked on this connection (rememberRevoked). The row is read and the kind and check run on every call; only
 * a successful signature check is cached, keyed by the confirmation id, the verifier's current device id and the
 * signed content, so a new approval key or an edited row is checked again. Never throws.
 */
export function confirmationCovers(db: Db, verifier: ProofVerifier, confirmation_id: string | null, kind: RelaxKind, check: (what: unknown) => boolean): boolean {
  return verifiedDecision(db, verifier, confirmation_id, kind, check) !== null;
}

/**
 * confirmationCovers for what a decision ENDED (a mode row's ended_proof_id): the same checks, except that a decision
 * seen revoked still counts. Revoking a decision withdraws what it put in force (an unrestricted row it inserted, a
 * Mission Pass), so a copy or a write-back of it cannot bring that back. It does not undo the rows the person ended with
 * the same decision: `align mode unrestricted` over a design_only lock ends that lock and inserts the unrestricted row
 * under one proof, and turning the unrestricted row off later revokes that proof; the design_only lock stays ended. A
 * copy of a revoked decision still covers only the rows its signed `end` names, which the person did end.
 */
export function endConfirmationCovers(db: Db, verifier: ProofVerifier, confirmation_id: string | null, kind: RelaxKind, check: (what: unknown) => boolean): boolean {
  return verifiedDecision(db, verifier, confirmation_id, kind, check, true) !== null;
}

/**
 * confirmationCovers, returning the decision time signed inside the proof (epoch ms) when it verifies, else null. A
 * reader that needs to know when the person decided reads it here, never from the row's decided_at or created_at
 * columns, which another program can rewrite without touching the signature.
 */
export function confirmationDecidedAt(db: Db, verifier: ProofVerifier, confirmation_id: string | null, kind: RelaxKind, check: (what: unknown) => boolean): number | null {
  const payload = verifiedDecision(db, verifier, confirmation_id, kind, check);
  return payload === null ? null : signedDecisionTime(payload);
}

/** The verified row's signed payload, or null: the one read confirmationCovers and confirmationDecidedAt share. */
function verifiedDecision(db: Db, verifier: ProofVerifier, confirmation_id: string | null, kind: RelaxKind, check: (what: unknown) => boolean, endsOnly = false): string | null {
  if (typeof confirmation_id !== "string" || !confirmation_id || !verifier) return null;
  try {
    const row = stmt(db, "SELECT kind, what, scope_sha256, decision_payload, decision_signature FROM human_confirmations WHERE confirmation_id = ?").get(confirmation_id) as
      | { kind: string; what: string; scope_sha256: string; decision_payload: string; decision_signature: string }
      | undefined;
    if (!row || row.kind !== kind || typeof row.what !== "string" || sha256(row.what) !== row.scope_sha256) return null;
    // A decision this process saw revoked stays revoked, whatever the row (or a copy of it) says now; for what it ended
    // (endConfirmationCovers) a revocation changes nothing.
    if (!endsOnly && REVOKED.get(db)?.has(row.decision_signature)) return null;
    const parsed = parseWhat(row.what, kind);
    if (!parsed || check(parsed) !== true) return null;
    const deviceId = safeDeviceId(verifier);
    if (deviceId === null) return null;
    const key = `${confirmation_id}\0${deviceId}\0${row.scope_sha256}\0${sha256(`${row.decision_payload}\0${row.decision_signature}`)}`;
    let cache = VERIFIED.get(verifier);
    if (cache?.has(key)) return row.decision_payload;
    if (!safeCovers(verifier, row.what, { payload: row.decision_payload, signature: row.decision_signature })) return null;
    if (!cache) VERIFIED.set(verifier, (cache = new Map()));
    if (cache.size >= VERIFIED_MAX) cache.clear();
    cache.set(key, true);
    return row.decision_payload;
  } catch {
    return null;
  }
}

// ---- Verifiers -----------------------------------------------------------------------------------------------------

/** A verifier with no key behind it: nothing verifies, so every relaxing row reads as not relaxed. */
export function nullProofVerifier(): ProofVerifier {
  return { covers: () => false, deviceId: () => null };
}

/**
 * A verifier that accepts a proof any of the given verifiers accepts (the local approval key, and in PR 5 the remote
 * token proofs of this align-d process). Its device id joins theirs, so the confirmationCovers cache follows a change
 * in any of them.
 */
export function anyVerifier(...v: (ProofVerifier | null)[]): ProofVerifier {
  const list = v.filter((x): x is ProofVerifier => !!x);
  return {
    covers: (what, proof) => list.some((x) => safeCovers(x, what, proof)),
    deviceId: () => {
      const ids = list.map(safeDeviceId).filter((id): id is string => id !== null);
      return ids.length ? ids.join("+") : null;
    },
  };
}

// ---- The CLI path --------------------------------------------------------------------------------------------------

/**
 * The Windows refusal (B7, D21): no approval key exists there yet. B7's sentence about approving from the phone (align
 * remote) stays left out: the command exists from PR 5 on, but the phone remote runs inside align-d, which does not
 * run on Windows yet, and `align remote slack setup` needs the approval key, so it is refused there too
 * (windowsOverrideText). The text must not promise a phone approval until both exist on Windows. Every lock that can
 * be set on Windows has an end time
 * (align mode and boundary add need --ttl there, agent locks end on their own, and a call or pause-all is refused).
 * So the sentence names the end time every lock has, never a --ttl the person may not have given (an agent's lock).
 */
export const WINDOWS_RELAX_TEXT =
  "Loosening a lock needs an approval key, and Align has none for Windows yet. Every lock on Windows ends on its own at its end time; align mode status shows it.";

/** The Windows refusal for one command: "<label> needs the person's approval key. <WINDOWS_RELAX_TEXT>". */
export function windowsRelaxText(label: string): string {
  return `${label} needs the person's approval key. ${WINDOWS_RELAX_TEXT}`;
}

/**
 * The Windows refusal for a command that loosens no lock (a cli_override such as `align mission enable`): it cannot be
 * run on Windows until Align has an approval key there, and the lock sentences of WINDOWS_RELAX_TEXT do not apply.
 */
export function windowsOverrideText(label: string): string {
  return `${label} needs the person's approval key, and Align has none for Windows yet, so it cannot be run on Windows.`;
}

/** cli_override commands asked only while a lock is live (supervise/cli.ts confirmWhileLocked): the lock text fits them. */
const LOCKED_OVERRIDES: ReadonlySet<string> = new Set<CliOverrideCommand>(["supervise_uninstall", "supervise_rollback_legacy", "supervise_install_change"]);

/** The Windows refusal for a request: the lock text for a loosening, the override text for a command that loosens none. */
function windowsTextFor(req: RelaxRequest, label: string): string {
  if (req?.kind !== "cli_override") return windowsRelaxText(label);
  const what = typeof req.what === "string" ? parseWhat(req.what, req.kind) : null;
  return LOCKED_OVERRIDES.has(String(what?.command ?? "")) ? windowsRelaxText(label) : windowsOverrideText(label);
}

/**
 * The checks confirmCli makes before it asks for any approval, for a caller that must stop before it writes anything:
 * a person must be at the terminal (requirePersonFor), and Windows, where Align has no approval key, is refused with
 * the text for this request. Throws McStop.
 */
export function confirmPreflight(env: NodeJS.ProcessEnv, port: Pick<ApprovalPort, "platform">, req: RelaxRequest, label = labelFor(req)): void {
  requirePersonFor(label, env);
  if (port.platform === "win32") throw new McStop(windowsTextFor(req, label), 1);
}
/** The helper-outdated refusal (B7): also given when the window program is not built at all. */
export const HELPER_OUTDATED_TEXT =
  "The approval window on this Mac is out of date or not built. Install the Xcode command line tools, run `npm run build:confirm-helper` in the align-agent package, then try again.";

/** "<what> needs your approval key. ..." (B7). */
export function needsKeyText(what: string): string {
  return `${what} needs your approval key. Run it yourself in a terminal; you will be asked to confirm with Touch ID or your approval key.`;
}

const KIND_LABELS: Readonly<Record<Exclude<RelaxKind, "fleet_resume" | "cli_override">, string>> = {
  mission_pass: "align mission pass",
  mode_relax: "align mode",
  boundary_remove: "align boundary remove",
  action_approve: "align approve-action",
};
// Only commands whose CLI name exists today are named; the rest read "This command". Exported for ui/confirm.ts
// terminalCommand, which builds the command a person runs from these names rather than a second table.
export const OVERRIDE_LABELS: Readonly<Partial<Record<CliOverrideCommand, string>>> = {
  mission_enable: "align mission enable",
  supervise_uninstall: "align supervise uninstall",
  supervise_rollback_legacy: "align supervise rollback-legacy",
  supervise_install_change: "align supervise install",
  lane_land_unverified: "align lane land --unverified",
  lane_land_locked: "align lane land",
  lane_drop_force: "align lane drop --force",
  verify_cmd_set: "align lane create --verify",
  budget_resume: "align supervise control",
  remote_setup: "align remote slack setup",
  failover_auto_on: "align mission failover --auto on",
  failover_reopen_held: "align mission failover",
  watch_auto_heal: "align watch add --auto-heal",
  watch_cancel: "align watch cancel",
  update_post_pr: "align update --post-pr",
  audit_post_pr: "align audit --post-pr",
  clean_caches: "align clean --caches",
  clean_archive: "align clean --archive-to",
};

/** The command a request is for, as the person typed it, for the person-only and needs-your-key sentences. */
function labelFor(req: RelaxRequest): string {
  const what = typeof req?.what === "string" ? parseWhat(req.what, req.kind) : null;
  if (req?.kind === "fleet_resume") return what?.scope === "call_off" ? "align fleet call off" : "align fleet resume-all";
  if (req?.kind === "cli_override") return OVERRIDE_LABELS[what?.command as CliOverrideCommand] ?? "This command";
  return KIND_LABELS[req?.kind as keyof typeof KIND_LABELS] ?? "This command";
}

/** The not_enrolled hint for the platform the approval port runs on: Touch ID on a Mac, the software key on Linux. */
export function notEnrolledHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "No approval key is set up on this Mac. Run the command yourself in a terminal at the Mac's own desktop, not over SSH; the first time, Align sets up the key and asks for your password or Touch ID.";
  if (platform === "linux") return "No approval key is set up on this computer. Run the command again with --allow-software-key (or set ALIGN_ALLOW_SOFTWARE_KEY=1) to set one up.";
  return "No approval key is set up on this computer.";
}

const REFUSAL_HINTS: Readonly<Record<Exclude<ConfirmRefusal, "unsupported_platform">, string>> = {
  not_person: PERSON_ONLY_HINT,
  not_enrolled: notEnrolledHint("linux"),
  cancelled: "The approval was cancelled, so nothing changed.",
  expired: "The approval window closed before you answered. Run the command again.",
  invalid: "The approval did not verify, so nothing changed. Run the command again.",
  helper_outdated: HELPER_OUTDATED_TEXT,
};

/**
 * The one helper every relaxing CLI command uses: a person must be at the terminal (requirePersonFor), the approval
 * port shows one window, and the signed answer is recorded with actor human_cli. Returns the "hc_" id for
 * applyRelaxAction or bindConfirmation. Any refusal throws McStop with the "needs your key" text and a hint for the
 * reason (the not_enrolled hint names the port's platform); on Windows, where Align has no approval key, it throws the
 * Windows text without asking the port. `now` is the time the command started; the time the person spent in the
 * approval window (measured with `clock`, the wall clock by default) is added to it before the answer is recorded, so
 * a slow Touch ID prompt or a first-time key setup does not make a brand-new decision look stale. `label` is the
 * command as the person typed it, for a request that more than one command makes.
 */
export async function confirmCli(
  env: NodeJS.ProcessEnv,
  port: ApprovalPort,
  db: Db,
  verifier: ProofVerifier,
  req: RelaxRequest,
  now: number,
  clock: () => number = Date.now,
  label = labelFor(req),
): Promise<string> {
  confirmPreflight(env, port, req, label);
  let answer: ConfirmedRelax | { readonly refused: ConfirmRefusal };
  const started = readClock(clock);
  try {
    answer = await port.confirm(req);
  } catch {
    answer = { refused: "invalid" };
  }
  const waited = Math.max(0, readClock(clock) - started);
  if (!answer || "refused" in answer) {
    const reason: ConfirmRefusal = answer?.refused ?? "invalid";
    if (reason === "unsupported_platform") throw new McStop(windowsRelaxText(label), 1);
    const hint = reason === "not_enrolled" ? notEnrolledHint(port.platform) : (REFUSAL_HINTS[reason] ?? REFUSAL_HINTS.invalid);
    throw new McStop(needsKeyText(label), 1, hint);
  }
  try {
    return recordConfirmation(db, req, answer, "human_cli", null, verifier, now + (Number.isFinite(waited) ? waited : 0));
  } catch (err) {
    const stale = err instanceof Error && /too old/.test(err.message);
    throw new McStop(needsKeyText(label), 1, stale ? REFUSAL_HINTS.expired : REFUSAL_HINTS.invalid);
  }
}

/** A clock reading, or 0 when the clock throws or returns something that is not a time. */
function readClock(clock: () => number): number {
  try {
    const t = clock();
    return typeof t === "number" && Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  }
}

// ---- The approval key: Mission Control's own folder (D32) ---------------------------------------------------------

/** The last line of every relax approval window (B7). */
export const APPROVE_ONLY_TEXT = "Approve only what you started.";
/** Printed once when an approval key is set up without a passphrase, and by align mission status while it has none (B7). */
export const KEY_WITHOUT_PASSPHRASE_TEXT = "Your approval key has no passphrase, so a program running as you could use it to approve for you.";

/** Where Mission Control keeps its approval key and signed decisions: state.db, confirm/, bin/, tmp/ (D32). */
export function approvalsHome(supervisionHome: string): string {
  return path.join(supervisionHome, "approvals");
}

/** The approval window's text for a relax request: the request's own statement, then the B7 last line once. */
export function relaxStatement(statement: string): string {
  const text = typeof statement === "string" ? statement.trimEnd() : "";
  if (text.endsWith(APPROVE_ONLY_TEXT)) return text;
  return text ? `${text}\n\n${APPROVE_ONLY_TEXT}` : APPROVE_ONLY_TEXT;
}

const isRegularFile = (file: string): boolean => {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
};

/** True when the software key in this approvals folder is stored without a passphrase and is the enrolled key. */
function plainSoftwareKey(dir: string, enrolled: Pick<Enrollment, "deviceId"> | null): boolean {
  if (!enrolled) return false;
  const envelope = readSoftwareKeyFile(path.join(dir, "confirm", SOFTWARE_KEY_FILENAME));
  return envelope !== null && envelope.kdf === "none" && envelope.device_id === enrolled.deviceId;
}

/**
 * Whether the approval key in <supervisionHome>/approvals is a software key stored without a passphrase (so any program
 * running as this user can sign with it). Reads only: the key file, and approvals/state.db opened read-only when it
 * exists; never creates the approvals folder, a store or <supervisionHome>/v3. Never throws.
 */
export function approvalKeyWithoutPassphrase(supervisionHome: string): boolean {
  const dir = approvalsHome(supervisionHome);
  const file = path.join(dir, "state.db");
  if (!isRegularFile(path.join(dir, "confirm", SOFTWARE_KEY_FILENAME)) || !isRegularFile(file)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
    return plainSoftwareKey(dir, currentEnrollment(db));
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

/**
 * Whether Mission Control accepts this approval key here. No Align command makes a software key on a Mac, so one found
 * there was put in by something else and counts as no key, unless ALIGN_ALLOW_SOFTWARE_KEY=1 is set for this process.
 * That setting is stored nowhere: align-d has it from the shell that started it, where an agent's marker cancels it.
 */
export function keyAccepted(key: Enrollment, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return key.assurance !== "software-key" || platform !== "darwin"
    || (env.ALIGN_ALLOW_SOFTWARE_KEY === "1" && !AGENT_ENV_MARKERS.some((name) => env[name]));
}

/** The approval method a key's assurance proves: Touch ID, or the software key confirmed at the terminal. */
function methodFor(assurance: Enrollment["assurance"]): ApprovalMethod | null {
  if (assurance === undefined || assurance === "touch-id") return "touch_id";
  if (assurance === "software-key") return "tty_ed25519";
  return null;
}

const REFUSED_BY: Readonly<Partial<Record<RefusalCode, ConfirmRefusal>>> = {
  decision_cancelled: "cancelled",
  decision_expired: "expired",
  not_enrolled: "not_enrolled",
};

/** What v3ApprovalPort can be given in place of the real helper, clock, terminal output and platform. */
export interface V3ApprovalDeps {
  /** The approval helper (tests). Default: approvalHelperFor over the approvals folder. */
  readonly helper?: HelperPort;
  /** The clock the challenge and decision times use (default Date.now). */
  readonly now?: () => number;
  /** --allow-software-key: on Linux, a missing key may be set up as a software key (also ALIGN_ALLOW_SOFTWARE_KEY=1). */
  readonly allowSoftwareKey?: boolean;
  /** Default process.platform. */
  readonly platform?: NodeJS.Platform;
  /** Where the one-time key setup lines go (default stderr). */
  readonly io?: { err(t: string): void };
  /**
   * Puts the approval window program in place on a Mac (default: v3/cli.ts installHelper, a sha compare that replaces
   * an installed helper that differs from this package's build). Tests that inject a helper skip it unless they pass
   * this.
   */
  readonly installHelper?: (cfg: V3Config) => void;
}

/**
 * The production approval port (B10 rule 1): one approval window of kind relax, signed by Mission Control's approval
 * key in <supervision home>/approvals (D32). Windows is refused (unsupported_platform, D21). The store is opened with
 * openV3Store on that folder, so the first use creates approvals/ and never <home>/v3. On a Mac the helper program is
 * put in place first on every call (installHelper's sha compare), so a helper built before kind relax is replaced; a
 * helper that still refuses the kind, or one that cannot be put in place (key or not), is helper_outdated. With no key yet: a Mac sets one up with Touch ID; Linux sets
 * up a software key only with allowSoftwareKey or ALIGN_ALLOW_SOFTWARE_KEY=1 (as align on does), else not_enrolled; a
 * key set up without a passphrase prints KEY_WITHOUT_PASSPHRASE_TEXT once. Every statement ends with
 * APPROVE_ONLY_TEXT. env is the supervision environment (ALIGN_HOME is the supervision home). Never throws: any
 * failure is a refusal.
 */
export function v3ApprovalPort(env: NodeJS.ProcessEnv, deps: V3ApprovalDeps = {}): ApprovalPort {
  const platform = deps.platform ?? process.platform;
  const io = deps.io ?? { err: (t: string) => void process.stderr.write(`${t}\n`) };
  const allowSoftwareKey = deps.allowSoftwareKey === true || env.ALIGN_ALLOW_SOFTWARE_KEY === "1";
  return Object.freeze({
    platform,
    async confirm(req: RelaxRequest): Promise<ConfirmedRelax | { readonly refused: ConfirmRefusal }> {
      if (platform === "win32") return { refused: "unsupported_platform" };
      if (!req || !RELAX_KINDS.has(req.kind) || typeof req.what !== "string" || !parseWhat(req.what, req.kind)) return { refused: "invalid" };
      if (typeof req.statement !== "string" || !req.statement.trim()) return { refused: "invalid" };
      let db: DatabaseSync | null = null;
      try {
        // The v3 modules that set up and drive the approval window load only here, so importing this file stays light.
        const [{ loadV3Config }, { openV3Store }, { approvalHelperFor }, rules, cli] = await Promise.all([
          import("../v3/config.ts"), import("../v3/store.ts"), import("../v3/runtime.ts"), import("../v3/rules.ts"), import("../v3/cli.ts"),
        ]);
        const cfg: V3Config = Object.freeze({ ...loadV3Config(env, deps.now ?? Date.now), home: approvalsHome(alignHome(env)) });
        db = openV3Store(cfg.home);
        const found = rules.currentEnrollment(db);
        let enrolled = found && keyAccepted(found, platform, env) ? found : null;
        if (platform === "darwin" && enrolled?.assurance !== "software-key" && (deps.installHelper || !deps.helper)) {
          try {
            (deps.installHelper ?? ((c: V3Config) => cli.installHelper(c, io)))(cfg);
          } catch (err) {
            // Only the reason: the v3 Stop's next step names `align on`, which is not how a Mission Control command
            // goes on. The refusal's hint (HELPER_OUTDATED_TEXT) says what to do, with or without a key: with no
            // window program a key cannot be set up either, so not_enrolled's "set one up" hint would mislead.
            const message = (err as { message?: unknown })?.message;
            io.err(typeof message === "string" && message ? message : "The approval window program could not be put in place.");
            return { refused: "helper_outdated" };
          }
        }
        const helper = deps.helper ?? approvalHelperFor(cfg, enrolled, env);
        if (!enrolled) {
          if (platform !== "darwin" && !allowSoftwareKey) return { refused: "not_enrolled" };
          const made = await rules.enroll(db, cfg, helper);
          if (typeof made === "string") return { refused: made === "decision_cancelled" ? "cancelled" : made === "decision_expired" ? "expired" : "not_enrolled" };
          enrolled = made;
          if (plainSoftwareKey(cfg.home, enrolled)) io.err(KEY_WITHOUT_PASSPHRASE_TEXT);
        }
        const method = methodFor(enrolled.assurance);
        if (!method) return { refused: "invalid" };
        // The window is shown through a wrapper that notes a helper refusing kind relax (built before it existed).
        let unknownKind = false;
        const assurance = (helper as { readonly assurance?: unknown }).assurance;
        const watched: HelperPort = Object.freeze({
          ...(typeof assurance === "string" ? { assurance } : {}),
          enroll: (challenge: Parameters<HelperPort["enroll"]>[0]) => helper.enroll(challenge),
          decide: async (challenge: Parameters<HelperPort["decide"]>[0]): Promise<HelperOutcome> => {
            const outcome = await helper.decide(challenge);
            if (outcome?.status === "unavailable" && outcome.reason === "unsupported_kind") unknownKind = true;
            return outcome;
          },
        });
        const decided = await rules.requestDecision(db, cfg, watched, {
          kind: "relax", statement: relaxStatement(req.statement), scope: { what: req.what, item: null },
        });
        if (typeof decided === "string") return { refused: unknownKind ? "helper_outdated" : REFUSED_BY[decided] ?? "invalid" };
        return { method, payload: decided.signed.payload, signature: decided.signed.signature, decided_at: decided.payload.decided_at };
      } catch {
        return { refused: "invalid" };
      } finally {
        try {
          db?.close();
        } catch {
          /* closed */
        }
      }
    },
  });
}

/** How long v3ProofVerifier keeps the enrolled key's device id before reading it again. */
export const VERIFIER_DEVICE_TTL_MS = 5_000;

/** A ProofVerifier over a read-only connection that can be closed (tests, and align-d at shutdown). */
export interface ClosableProofVerifier extends ProofVerifier {
  close(): void;
}

/**
 * The production verifier (B10 rule 2): covers(what, proof) is decisionCovers(db, "relax", { what, item: null }, proof)
 * against the key enrolled in <supervisionHome>/approvals/state.db. The store is opened read-only, lazily, and only once
 * the file exists, so a key set up after align-d started verifies without a restart; the device id is read at most
 * every VERIFIER_DEVICE_TTL_MS. It never calls openV3Store and never touches <supervisionHome>/v3 (its existence arms
 * the v3 gate, v3/armed.ts). Inside align-d, D33 wraps it in pinnedVerifier. Never throws.
 */
export function v3ProofVerifier(supervisionHome: string, deps: { now?: () => number; accepts?: (key: Enrollment) => boolean } = {}): ClosableProofVerifier {
  const file = path.join(approvalsHome(supervisionHome), "state.db");
  const clock = deps.now ?? Date.now;
  let db: DatabaseSync | null = null;
  let device: { id: string | null; at: number } | null = null;
  const accepted = (store: DatabaseSync): Enrollment | null => {
    const key = currentEnrollment(store);
    return key && (deps.accepts ?? keyAccepted)(key) ? key : null;
  };
  const open = (): DatabaseSync | null => {
    if (db) return db;
    if (!isRegularFile(file)) return null;
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 500 });
    } catch {
      db = null;
    }
    return db;
  };
  return {
    covers(what, proof) {
      if (typeof what !== "string" || !what || !proof || typeof proof.payload !== "string" || typeof proof.signature !== "string") return false;
      const store = open();
      return store !== null && accepted(store) !== null && decisionCovers(store, "relax", { what, item: null }, proof);
    },
    deviceId() {
      const now = readClock(clock);
      if (device && now >= device.at && now - device.at < VERIFIER_DEVICE_TTL_MS) return device.id;
      const store = open();
      let id: string | null = null;
      try {
        id = store ? accepted(store)?.deviceId ?? null : null;
      } catch {
        id = null;
      }
      device = { id, at: now };
      return id;
    },
    close() {
      try {
        db?.close();
      } catch {
        /* closed */
      }
      db = null;
      device = null;
    },
  };
}
