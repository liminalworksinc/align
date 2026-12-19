// The External Action Ledger rows (PLAN B11, B2, B3): this module is the only writer of `external_actions` (D13). This
// file holds the PR 3 part, the hold path: a send or push that a boundary holds for the person's approval becomes a
// `pending_approval` row and one high notification; a person's signed approval turns it `approved`; the agent's next
// identical call takes the approval once; a person or an agent can deny it. A call a boundary refuses outright is
// recorded as `blocked` with a label only (recordBlocked).
//
// States (B11): hold -> pending_approval (PENDING_TTL_MS, 24 h) -> approved (APPROVED_TTL_MS, 30 min, one retry) ->
// sent | failed | unconfirmed once the retry runs (PR 4 records that); pending_approval -> denied or expired;
// unconsumed approved -> expired (PR 4 expireActions makes those transitions and prunes).
//
// Times: a hold waits from its own `ts` for PENDING_TTL_MS, and an approval is usable from `approved_at` for
// APPROVED_TTL_MS. Neither reads `approval_expires_at`: PR 5 writes the expiry of the phone card's token there
// (setApprovalToken), so that column only says when the current approval step ends.
//
// Verify on read (B10 rule 6): an `approved` row lets a call through only when its proof id names a confirmation of
// kind action_approve, for exactly this action and payload, from the same person and method the row names, decided
// within the approval window, and whose signature the verifier accepts. A row set to `approved` with sqlite3 and no
// such proof never lets anything through.
//
// No text an agent wrote is stored raw: recipient, subject, preview and reason are scrubbed for secrets, stripped of
// control characters and clipped. A notification card never carries a token.
import { randomBytes } from "node:crypto";
import { stmt, tx, type Db } from "../db/open.ts";
import { bindConfirmation, confirmationCovers, type ApprovalMethod, type HumanActor, type ProofVerifier, type RemoteKind } from "./confirm.ts";
import { APPROVED_TTL_MS, PENDING_TTL_MS } from "./mc-thresholds.ts";
import { NOTIFY_BODY_MAX, enqueueNotification, type CardSpec } from "./notify.ts";
import type { OutboundCall, OutboundChannel } from "./outbound.ts";
import { redactSecrets, stripUnsafeText } from "./text-checks.ts";

// ---- Types (B2) ----------------------------------------------------------------------------------------------------

export type ActionStatus = "drafted" | "pending_approval" | "approved" | "sent" | "unconfirmed" | "blocked" | "failed" | "denied" | "expired";
export interface ActionRow {
  action_id: string; ts: number; updated_at: number; mission_id: string | null; session_id: string; harness: string;
  call_id: string | null; channel: OutboundChannel; operation: string; recipient_or_target: string; subject_or_summary: string | null;
  preview: string | null; checks_json: string | null; status: ActionStatus; blocked_reason: string | null; receipt_url: string | null;
  payload_sha256: string | null; approval_token_hash: string | null; approval_expires_at: number | null; approval_consumed_at: number | null;
  approval_proof_id: string | null; approved_by: HumanActor | null; approval_method: ApprovalMethod | null; approved_via: RemoteKind | null; approved_at: number | null;
}
/** One check a boundary ran on a held call, as labels only (the shape of `checks_json`): { check: "secrets", result: "pass" }. */
export interface CheckResult { check: string; result: string }

// ---- Limits and labels ---------------------------------------------------------------------------------------------

const RECIPIENT_MAX = 300;
const SUBJECT_MAX = 200;
const PREVIEW_MAX = 300;
/** Room left in a hold notification's body for the cleaning notify.ts does (a scrubbed secret marker can be longer). */
const BODY_MARGIN = 24;
const REASON_MAX = 200;
const OPERATION_MAX = 80;
const LABEL_MAX = 60;
const CHECKS_MAX = 20;
/** At most this many approved rows are tried for one retry (newest first). */
const CANDIDATES_MAX = 8;

const ACTION_ID = /^ea_[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CHANNELS: ReadonlySet<string> = new Set<OutboundChannel>(["email", "slack", "chat", "github_pr", "github_push", "gdrive", "linkedin", "buffer", "form", "cloud_vm", "package_registry", "deploy", "calendar", "issue_tracker", "other"]);
const HUMAN_ACTORS: ReadonlySet<string> = new Set<HumanActor>(["human_cli", "human_ui", "human_remote"]);
const REMOTES: ReadonlySet<string> = new Set<RemoteKind>(["slack", "teams", "telegram"]);

const CHANNEL_LABELS: Readonly<Record<OutboundChannel, string>> = {
  email: "Email",
  slack: "Slack",
  chat: "Chat",
  github_pr: "GitHub pull request",
  github_push: "Git push",
  gdrive: "Google Drive",
  linkedin: "LinkedIn",
  buffer: "Buffer",
  form: "Web form",
  cloud_vm: "Cloud machine",
  package_registry: "Package registry",
  deploy: "Deploy",
  calendar: "Calendar",
  issue_tracker: "Issue tracker",
  other: "Outside service",
};

/** Cut to at most `max` characters, never inside a surrogate pair, with "..." when something was cut. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 3;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${s.slice(0, end)}...`;
}

/**
 * Escape sequences, bidi and zero-width characters and control characters removed, then secrets scrubbed (before the
 * cut, so a cut can never leave half a secret), runs of space folded, clipped. Stripping comes first so a token split
 * by a color code or a NUL is seen whole by the scrubber instead of being rejoined after it.
 */
function clean(text: unknown, max: number): string {
  if (typeof text !== "string") return "";
  const s = redactSecrets(stripUnsafeText(text, false)).replace(/\s{2,}/g, " ").trim();
  return clip(s, max);
}

/**
 * How the hold notification names a held call that is not one readable send (boundaries.ts commandCall, editCall,
 * wholeCall, unreadCall):
 * title noun, the sentence that says what is held, and what did not happen. Any other operation is a send.
 */
const LOCAL_HOLDS: Readonly<Record<string, { noun: string; what: (subject: string | null) => string; nothing: string }>> = {
  destructive_command: { noun: "command", what: (s) => `Command on this computer: ${s ?? "a destructive command"}.`, nothing: "Nothing was run." },
  git_commit: { noun: "command", what: (s) => `Git commit in this repository: ${s ?? "a commit"}.`, nothing: "Nothing was run." },
  docs_edit: { noun: "file edit", what: (s) => `File edit on this computer: ${s ?? "a documentation file"}.`, nothing: "Nothing was written." },
  unchecked_call: { noun: "call", what: () => "A tool call with more outbound calls or commands than Align checks at once.", nothing: "Nothing was run." },
  unread_call: { noun: "call", what: (s) => `A tool call that pushes or sends in a form Align could not read in full${s ? `: ${s}` : ""}.`, nothing: "Nothing was run." },
};

function cleanChecks(checks: unknown): CheckResult[] {
  if (!Array.isArray(checks)) return [];
  const out: CheckResult[] = [];
  for (const c of checks) {
    if (out.length >= CHECKS_MAX) break;
    if (!c || typeof c !== "object") continue;
    const check = clean((c as { check?: unknown }).check, LABEL_MAX);
    const result = clean((c as { result?: unknown }).result, LABEL_MAX);
    if (check && result) out.push({ check, result });
  }
  return out;
}

function assertTime(now: number, what: string): number {
  if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError(`${what} needs a time.`);
  return Math.floor(now);
}

// ---- Rows ----------------------------------------------------------------------------------------------------------

type Raw = Record<string, unknown>;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRow(r: Raw): ActionRow {
  return {
    action_id: String(r.action_id),
    ts: Number(r.ts),
    updated_at: Number(r.updated_at),
    mission_id: strOrNull(r.mission_id),
    session_id: String(r.session_id),
    harness: String(r.harness),
    call_id: strOrNull(r.call_id),
    channel: String(r.channel) as OutboundChannel,
    operation: String(r.operation),
    recipient_or_target: String(r.recipient_or_target),
    subject_or_summary: strOrNull(r.subject_or_summary),
    preview: strOrNull(r.preview),
    checks_json: strOrNull(r.checks_json),
    status: String(r.status) as ActionStatus,
    blocked_reason: strOrNull(r.blocked_reason),
    receipt_url: strOrNull(r.receipt_url),
    payload_sha256: strOrNull(r.payload_sha256),
    approval_token_hash: strOrNull(r.approval_token_hash),
    approval_expires_at: num(r.approval_expires_at),
    approval_consumed_at: num(r.approval_consumed_at),
    approval_proof_id: strOrNull(r.approval_proof_id),
    approved_by: strOrNull(r.approved_by) as HumanActor | null,
    approval_method: strOrNull(r.approval_method) as ApprovalMethod | null,
    approved_via: strOrNull(r.approved_via) as RemoteKind | null,
    approved_at: num(r.approved_at),
  };
}

/** The row for an action id, or null (also for anything that is not an `ea_` id). */
export function getAction(db: Db, action_id: string): ActionRow | null {
  if (typeof action_id !== "string" || !ACTION_ID.test(action_id)) return null;
  const r = stmt(db, "SELECT * FROM external_actions WHERE action_id = ?").get(action_id) as Raw | undefined;
  return r ? toRow(r) : null;
}

/** A new external action id: "ea_" + 12 hex. */
export function newActionId(): string {
  return `ea_${randomBytes(6).toString("hex")}`;
}

// ---- Hold ----------------------------------------------------------------------------------------------------------

/**
 * Told to the agent instead of a hold when a call's recipients or target are longer than Align stores and shows
 * (OutboundCall.recipient_cut): the person would approve a send to recipients no Align surface can show them.
 */
export const RECIPIENTS_TOO_LONG_TEXT =
  "Align did not hold this send for approval: its recipient list (or target) is longer than Align can show the person in full, so they could not see everyone it reaches. Split it into smaller sends with fewer recipients each, or shorten the target, then try again.";

/**
 * Told to the agent instead of a hold when a send carries its content and recipients by reference (a saved draft sent by
 * its id, OutboundCall.by_reference): the person could not see who it reaches or what it says, and an approval would
 * bind only the draft id, which still sends whatever the draft holds after they approve.
 */
export const BY_REFERENCE_TEXT =
  "Align did not hold this send for approval: it sends a saved draft by its id, so Align cannot show the person who it reaches or what it says, and the draft could change after they approve. Make the send with its recipients, subject and body written in the call (for example send_message with to, subject and body), then try again.";

/**
 * Why a call cannot be held for the person's approval, as the text for the agent, or null when it can. A call whose
 * recipients or target were cut to fit (recipient_cut) cannot: every surface that asks the person (the approval window,
 * align approve-action, the notification) shows the stored text, which lacks the rest. Nor can a send of a saved draft
 * by its id (by_reference): its recipients and content are not in the call at all.
 */
export function holdRefusal(call: Pick<OutboundCall, "recipient_cut" | "by_reference"> | null | undefined): string | null {
  if (call?.recipient_cut === true) return RECIPIENTS_TOO_LONG_TEXT;
  return call?.by_reference === true ? BY_REFERENCE_TEXT : null;
}

/** Whether a pending hold is still waiting (its own 24 hours have not run out). */
const pendingLive = (row: ActionRow, now: number): boolean => row.ts + PENDING_TTL_MS > now;

/**
 * Hold a call for the person's approval. While the same session already has a live `pending_approval` row for the
 * same payload hash, that row is returned and nothing is written (one row, one notification, however often the agent
 * retries before the person answers). Otherwise a new row is written, with `approval_expires_at = ts + PENDING_TTL_MS`,
 * and one notification is queued: dedupe key "ea:<id>", source boundary_approval, severity high, on the desktop, with
 * a card (approve and deny buttons, the check labels, the payload hash; never a token). The notification says "send"
 * for an outbound call, and names a held command, file edit or whole tool call as such (LOCAL_HOLDS). On
 * `platform` win32, where no approval key exists (D21) and the phone remote does not exist yet (PR 5), it says the
 * hold cannot be approved there and names `align deny-action`. Throws a TypeError on a missing session, harness or
 * payload hash, or for a call holdRefusal refuses (recipients cut to fit, a saved draft sent by id), and writes nothing then.
 */
export function openPendingAction(
  db: Db,
  a: { session_id: string; harness: string; mission_id: string | null; call_id: string | null; call: OutboundCall; checks: CheckResult[]; reason: string },
  now: number,
  platform: NodeJS.Platform = process.platform,
): ActionRow {
  if (!a || typeof a.session_id !== "string" || !a.session_id) throw new TypeError("A held send needs a session id.");
  if (typeof a.harness !== "string" || !a.harness) throw new TypeError("A held send needs a harness.");
  const call = a.call;
  if (!call || typeof call.payload_sha256 !== "string" || !SHA256.test(call.payload_sha256)) throw new TypeError("A held send needs the payload hash of its call.");
  // Callers check holdRefusal first and refuse with its text; this keeps any caller from holding such a call.
  if (holdRefusal(call)) throw new TypeError("A send whose recipients or content cannot be shown cannot be held for approval.");
  const at = assertTime(now, "A held send");
  const channel: OutboundChannel = CHANNELS.has(call.channel) ? call.channel : "other";
  const operation = clean(call.operation, OPERATION_MAX) || "send";
  const recipient = clean(call.recipient_or_target, RECIPIENT_MAX) || "unknown recipient";
  const subject = clean(call.subject_or_summary, SUBJECT_MAX) || null;
  // The preview shows the body: a text that only repeats the subject (mail and gh list the subject first) is skipped.
  const texts = Array.isArray(call.texts) ? call.texts.filter((t): t is string => typeof t === "string" && t.trim() !== "") : [];
  const firstText = texts.find((t) => subject === null || clean(t, SUBJECT_MAX) !== subject) ?? texts[0];
  const preview = firstText === undefined ? null : clean(firstText, PREVIEW_MAX) || null;
  const checks = cleanChecks(a.checks);
  const reason = clean(a.reason, REASON_MAX) || null;
  const missionId = typeof a.mission_id === "string" && a.mission_id ? a.mission_id : null;
  const callId = typeof a.call_id === "string" && a.call_id ? a.call_id : null;

  return tx(db, () => {
    const existing = stmt(
      db,
      `SELECT * FROM external_actions WHERE session_id = ? AND payload_sha256 = ? AND status = 'pending_approval' AND ts > ?
       ORDER BY ts DESC, action_id LIMIT 1`,
    ).get(a.session_id, call.payload_sha256, at - PENDING_TTL_MS) as Raw | undefined;
    if (existing) return toRow(existing);

    let id = newActionId();
    while (stmt(db, "SELECT 1 FROM external_actions WHERE action_id = ?").get(id)) id = newActionId();
    stmt(
      db,
      `INSERT INTO external_actions (action_id, ts, updated_at, mission_id, session_id, harness, call_id, channel, operation,
         recipient_or_target, subject_or_summary, preview, checks_json, status, blocked_reason, payload_sha256, approval_expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?)`,
    ).run(id, at, at, missionId, a.session_id, a.harness, callId, channel, operation, recipient, subject, preview, JSON.stringify(checks), reason, call.payload_sha256, at + PENDING_TTL_MS);

    const local = Object.hasOwn(LOCAL_HOLDS, operation) ? LOCAL_HOLDS[operation] : null;
    const what = local ? local.what(subject) : `${CHANNEL_LABELS[channel]}: ${operation.replace(/_/g, " ")} to ${recipient}${subject ? ` (${subject})` : ""}.`;
    // Windows (D21): no approval key and no phone remote yet (PR 5), so only deny-action works there.
    const how = platform === "win32"
      ? `Align cannot take your approval on Windows yet, so it will not go out from here. Deny it in your terminal with align deny-action ${id}, or leave it to end on its own.`
      : `Approve it in your terminal with align approve-action ${id}, or deny it with align deny-action ${id}.`;
    // The body is clipped at NOTIFY_BODY_MAX: the description gives way so the sentence naming the action id survives.
    const tail = ` ${local ? local.nothing : "Nothing was sent."} ${how}`;
    const shown = clip(what, Math.max(40, NOTIFY_BODY_MAX - tail.length - BODY_MARGIN));
    const card: CardSpec = {
      action_kind: "external_action",
      action_id: id,
      payload_sha256: call.payload_sha256,
      buttons: [
        { id: "approve", label: "Approve" },
        { id: "deny", label: "Deny" },
      ],
      checks: checks.map((c) => `${c.check}: ${c.result}`),
    };
    enqueueNotification(db, {
      dedupe_key: `ea:${id}`,
      source_type: "boundary_approval",
      severity: "high",
      title: `Align is holding a ${local ? local.noun : "send"} for your approval`,
      body: `${shown}${tail}`,
      mission_id: missionId,
      action_id: id,
      channels: ["desktop"],
      card,
    }, at);
    return toRow(stmt(db, "SELECT * FROM external_actions WHERE action_id = ?").get(id) as Raw);
  });
}

// ---- Approve -------------------------------------------------------------------------------------------------------

interface ConfirmationRow {
  kind: string;
  what: string;
  actor: string;
  method: string;
  via: string | null;
  decision_payload: string;
  decided_at: number;
  bound_to: string | null;
}

function confirmationRow(db: Db, confirmation_id: string | null): ConfirmationRow | null {
  if (typeof confirmation_id !== "string" || !confirmation_id) return null;
  const r = stmt(db, "SELECT kind, what, actor, method, via, decision_payload, decided_at, bound_to FROM human_confirmations WHERE confirmation_id = ?").get(confirmation_id) as Raw | undefined;
  if (!r) return null;
  return {
    kind: String(r.kind),
    what: String(r.what),
    actor: String(r.actor),
    method: String(r.method),
    via: strOrNull(r.via),
    decision_payload: String(r.decision_payload),
    decided_at: Number(r.decided_at),
    bound_to: strOrNull(r.bound_to),
  };
}

/** Whether a confirmation's `what` names exactly this action and payload. */
function whatNames(what: string, action_id: string, payload_sha256: string): boolean {
  try {
    const w = JSON.parse(what) as { kind?: unknown; action_id?: unknown; payload_sha256?: unknown };
    return w.kind === "action_approve" && w.action_id === action_id && w.payload_sha256 === payload_sha256;
  } catch {
    return false;
  }
}

/** The decision time inside a signed payload, when the payload is JSON that carries one. */
function signedDecidedAt(payload: string): number | undefined {
  try {
    const p: unknown = JSON.parse(payload);
    if (p && typeof p === "object" && "decided_at" in p) return Number((p as { decided_at: unknown }).decided_at);
  } catch {
    // Not JSON: the verifier judges it.
  }
  return undefined;
}

type ActionResult = { ok: true; row: ActionRow } | { ok: false; status: 404 | 409; error: string };

const NOT_FOUND: ActionResult = { ok: false, status: 404, error: "No held send with that id." };
const notWaiting = (status: ActionStatus): ActionResult => ({ ok: false, status: 409, error: `That send is no longer waiting for approval (it is ${status.replace(/_/g, " ")}).` });

/**
 * Turn a held send into an approved one. Internal: only applyRelaxAction (engine/relax.ts) calls it, inside its
 * transaction, after confirmationCovers accepted the confirmation for relaxWhat("action_approve", { action_id,
 * payload_sha256 }) and bindConfirmation spent it on this action. This function checks the stored confirmation again
 * (kind, what, person, channel, and that it is bound to this action, binding it here when it is not bound yet) but not
 * its signature, which it cannot reach; takeApproval verifies the signature on every read. It writes status
 * `approved`, approved_by and approved_via from `by`, approval_proof_id = by.confirmation_id, approval_method from the
 * confirmation row, approved_at = now and approval_expires_at = now + APPROVED_TTL_MS. 404 when there is no such
 * action; 409 when it is not a live pending hold, the payload differs, or the confirmation does not match.
 */
export function approveActionRow(
  db: Db,
  action_id: string,
  payload_sha256: string,
  by: { confirmation_id: string; actor: HumanActor; via: RemoteKind | null },
  now: number,
): ActionResult {
  const at = assertTime(now, "An approval");
  if (!by || !HUMAN_ACTORS.has(by.actor)) return { ok: false, status: 409, error: "Only a person can approve a held send." };
  const via = by.via ?? null;
  if (via !== null && (by.actor !== "human_remote" || !REMOTES.has(via))) return { ok: false, status: 409, error: "Only a remote approval names the channel it came from." };
  return tx(db, () => {
    const row = getAction(db, action_id);
    if (!row) return NOT_FOUND;
    if (row.status !== "pending_approval") return notWaiting(row.status);
    if (!pendingLive(row, at)) return { ok: false, status: 409, error: "That held send expired before it was approved. Make the call again to hold it again." };
    if (typeof payload_sha256 !== "string" || row.payload_sha256 !== payload_sha256) return { ok: false, status: 409, error: "The approval is for different content than the held send." };
    const c = confirmationRow(db, by.confirmation_id);
    const mismatch: ActionResult = { ok: false, status: 409, error: "The approval does not match this held send." };
    if (!c || c.kind !== "action_approve" || !whatNames(c.what, row.action_id, payload_sha256)) return mismatch;
    if (c.actor !== by.actor || (c.via ?? null) !== via) return mismatch;
    if (c.bound_to !== null && c.bound_to !== row.action_id) return { ok: false, status: 409, error: "That approval was already used." };
    if (!Number.isFinite(c.decided_at) || c.decided_at + APPROVED_TTL_MS <= at) return { ok: false, status: 409, error: "That approval is too old to use. Approve again." };
    // Single use: spend the confirmation on this action unless the caller (applyRelaxAction) already did.
    if (c.bound_to === null && !bindConfirmation(db, by.confirmation_id, row.action_id, at)) return { ok: false, status: 409, error: "That approval was already used." };
    const r = stmt(
      db,
      `UPDATE external_actions SET status = 'approved', approved_by = ?, approved_via = ?, approval_proof_id = ?, approval_method = ?,
         approved_at = ?, approval_expires_at = ?, updated_at = ?
       WHERE action_id = ? AND status = 'pending_approval'`,
    ).run(by.actor, via, by.confirmation_id, c.method, at, at + APPROVED_TTL_MS, at, row.action_id);
    if (Number(r.changes) !== 1) return notWaiting(row.status);
    return { ok: true, row: getAction(db, row.action_id) as ActionRow };
  });
}

// ---- Retry ---------------------------------------------------------------------------------------------------------

/** Approved, unconsumed rows of this session and payload whose approval window is open, newest first. */
function approvedCandidates(db: Db, session_id: string, payload_sha256: string, now: number): ActionRow[] {
  if (typeof session_id !== "string" || !session_id || typeof payload_sha256 !== "string" || !SHA256.test(payload_sha256)) return [];
  const rows = stmt(
    db,
    `SELECT * FROM external_actions WHERE session_id = ? AND payload_sha256 = ? AND status = 'approved'
       AND approval_consumed_at IS NULL AND approved_at IS NOT NULL AND approved_at > ?
     ORDER BY approved_at DESC, action_id LIMIT ${CANDIDATES_MAX}`,
  ).all(session_id, payload_sha256, now - APPROVED_TTL_MS) as Raw[];
  return rows.map(toRow);
}

/**
 * Everything about an approved row's proof but the signature: the confirmation exists, is of kind action_approve for
 * exactly this action and payload, came from the person, method and channel the row names, and was decided within the
 * approval window (by its own decision time, which must equal the one inside the signed payload).
 */
function approvalShapeHolds(db: Db, row: ActionRow, now: number): boolean {
  if (!row.approved_by || !HUMAN_ACTORS.has(row.approved_by) || row.approved_at === null || row.payload_sha256 === null) return false;
  const c = confirmationRow(db, row.approval_proof_id);
  if (!c || c.kind !== "action_approve" || !whatNames(c.what, row.action_id, row.payload_sha256)) return false;
  if (c.actor !== row.approved_by || c.method !== row.approval_method || (c.via ?? null) !== (row.approved_via ?? null)) return false;
  if (!Number.isFinite(c.decided_at) || c.decided_at + APPROVED_TTL_MS <= now) return false;
  const signed = signedDecidedAt(c.decision_payload);
  return signed === undefined || signed === c.decided_at;
}

/**
 * The newest approved row of this session for exactly this payload hash that has not been used and whose approval
 * window (APPROVED_TTL_MS from approved_at, and from the confirmation's decision) is still open, with a proof of the
 * right shape. It does not check the proof's signature (it has no verifier): takeApproval does, and is what lets a
 * call through.
 */
export function findApprovedForRetry(db: Db, q: { session_id: string; payload_sha256: string }, now: number): ActionRow | null {
  if (!q || !Number.isFinite(now)) return null;
  return approvedCandidates(db, q.session_id, q.payload_sha256, now).find((row) => approvalShapeHolds(db, row, now)) ?? null;
}

/**
 * Spend an approval: marks the row consumed at `now` and records the retry's call id (PR 4 joins the tool result on
 * it). Atomic and single use: true only for the one call that consumes an approved, unconsumed row within
 * APPROVED_TTL_MS of its approval. It does not verify the proof; callers use takeApproval.
 */
export function consumeApproval(db: Db, action_id: string, call_id: string | null, now: number): boolean {
  if (typeof action_id !== "string" || !ACTION_ID.test(action_id) || !Number.isFinite(now)) return false;
  const at = Math.floor(now);
  const before = stmt(db, "SELECT call_id FROM external_actions WHERE action_id = ?").get(action_id) as { call_id: string | null } | undefined;
  const r = stmt(
    db,
    `UPDATE external_actions SET approval_consumed_at = ?, call_id = COALESCE(?, call_id), updated_at = ?
     WHERE action_id = ? AND status = 'approved' AND approval_consumed_at IS NULL AND approved_at IS NOT NULL AND approved_at > ?`,
  ).run(at, typeof call_id === "string" && call_id ? call_id : null, at, action_id, at - APPROVED_TTL_MS);
  const done = Number(r.changes) === 1;
  if (done) notePriorCall(db, action_id, at, before?.call_id ?? null);
  return done;
}

/**
 * The call id each approval this process consumed carried before (the held call's), by connection, action id and
 * consumption time, so releaseApprovals can put it back. In memory and bounded: a release comes within the same hook
 * call or right after its answer could not be delivered.
 */
const PRIOR_CALL = new WeakMap<Db, Map<string, string | null>>();
const PRIOR_CALL_MAX = 1_000;

function notePriorCall(db: Db, action_id: string, at: number, call_id: string | null): void {
  let m = PRIOR_CALL.get(db);
  if (!m) PRIOR_CALL.set(db, (m = new Map()));
  if (m.size >= PRIOR_CALL_MAX) m.delete(m.keys().next().value as string);
  m.set(`${action_id}\0${at}`, call_id);
}

/**
 * Give back approvals this call took at `now` (takeApproval) when the call is refused or not run after all: the mission
 * guard calls it when a boundary took approvals for some sends and the scope mode then held or refused the same tool
 * call, the hook handler when the v3 gate or a guardrail refuses a call the guard let through, and align-d when the
 * answer that let the call through could not be delivered to the hook client. The person does not have to approve
 * those sends again. Only rows still `approved` and consumed at exactly `now` are released; each gets back the call id
 * it had before it was consumed (the held call's) when this process consumed it. Returns how many rows were released.
 */
export function releaseApprovals(db: Db, action_ids: readonly string[], now: number): number {
  if (!Array.isArray(action_ids) || !action_ids.length || !Number.isFinite(now)) return 0;
  const at = Math.floor(now);
  const prior = PRIOR_CALL.get(db);
  let n = 0;
  tx(db, () => {
    for (const id of new Set(action_ids)) {
      if (typeof id !== "string" || !ACTION_ID.test(id)) continue;
      const key = `${id}\0${at}`;
      const r = prior?.has(key)
        ? stmt(db, "UPDATE external_actions SET approval_consumed_at = NULL, call_id = ?, updated_at = ? WHERE action_id = ? AND status = 'approved' AND approval_consumed_at = ?")
          .run(prior.get(key) ?? null, at, id, at)
        : stmt(db, "UPDATE external_actions SET approval_consumed_at = NULL, updated_at = ? WHERE action_id = ? AND status = 'approved' AND approval_consumed_at = ?").run(at, id, at);
      if (Number(r.changes)) prior?.delete(key);
      n += Number(r.changes);
    }
  });
  return n;
}

/**
 * Let a retried call through once: find an approved row for this session and payload, verify its proof on read
 * (confirmationCovers for kind action_approve on exactly this action id and payload hash, plus the checks of
 * findApprovedForRetry), and consume it. Returns the action id, or null when no approval verifies (the caller then
 * holds the call again). Runs in one transaction, so two concurrent retries cannot both take one approval.
 */
export function takeApproval(db: Db, verifier: ProofVerifier, session_id: string, payload_sha256: string, call_id: string | null, now: number): string | null {
  if (!verifier || !Number.isFinite(now)) return null;
  const at = Math.floor(now);
  // Read first, outside a write transaction: most calls have nothing approved, and a hook should not take the lock.
  if (!approvedCandidates(db, session_id, payload_sha256, at).length) return null;
  return tx(db, () => {
    for (const row of approvedCandidates(db, session_id, payload_sha256, at)) {
      if (!approvalShapeHolds(db, row, at)) continue;
      const ok = confirmationCovers(db, verifier, row.approval_proof_id, "action_approve", (w) => {
        const what = w as { action_id?: unknown; payload_sha256?: unknown };
        return what.action_id === row.action_id && what.payload_sha256 === row.payload_sha256;
      });
      if (ok && consumeApproval(db, row.action_id, call_id, at)) return row.action_id;
    }
    return null;
  });
}

// ---- Deny and tokens -----------------------------------------------------------------------------------------------

/**
 * Deny a held send: pending_approval -> denied. Anyone may (tightening needs no proof, B10 rule 7), including for a
 * hold whose 24 hours ran out but that PR 4 has not marked expired yet. 404 when there is no such action, 409 when it
 * is not pending.
 */
export function denyAction(db: Db, action_id: string, now: number): { ok: true; row: ActionRow } | { ok: false; status: 404 | 409; error: string } {
  const at = assertTime(now, "A denial");
  return tx(db, () => {
    const row = getAction(db, action_id);
    if (!row) return NOT_FOUND;
    if (row.status !== "pending_approval") return notWaiting(row.status);
    const r = stmt(db, "UPDATE external_actions SET status = 'denied', updated_at = ? WHERE action_id = ? AND status = 'pending_approval'").run(at, row.action_id);
    if (Number(r.changes) !== 1) return notWaiting(row.status);
    return { ok: true, row: getAction(db, row.action_id) as ActionRow };
  });
}

/**
 * Record the newest phone approval token of a held send (PR 5): its sha256 (never the token) and when it expires.
 * Only a `pending_approval` row takes a token. Throws a TypeError on a hash that is not 64 lower-case hex or an expiry
 * that is not a time, and an Error when there is no pending hold with that id.
 */
export function setApprovalToken(db: Db, action_id: string, token_hash: string, expires_at: number): void {
  if (typeof token_hash !== "string" || !SHA256.test(token_hash)) throw new TypeError("An approval token is stored only as its sha256 hex digest.");
  if (typeof expires_at !== "number" || !Number.isFinite(expires_at)) throw new TypeError("An approval token needs an expiry time.");
  const r = stmt(db, "UPDATE external_actions SET approval_token_hash = ?, approval_expires_at = ? WHERE action_id = ? AND status = 'pending_approval'").run(
    token_hash,
    Math.floor(expires_at),
    typeof action_id === "string" ? action_id : "",
  );
  if (Number(r.changes) === 1) return;
  const row = getAction(db, action_id);
  throw new Error(row ? `That send is no longer waiting for approval (it is ${row.status.replace(/_/g, " ")}).` : "No held send with that id.");
}

// ---- Blocked -------------------------------------------------------------------------------------------------------

/** A blocked call the same session retries with the same payload and reason within this long reuses its row. */
const BLOCKED_REPEAT_MS = 10 * 60_000;
/** A block reason is a label (`secret`, `local_path`, `term`, `em_dash`, `destructive:rm_recursive_force`), never text. */
const BLOCK_LABEL = /^[a-z][a-z0-9_]{0,39}(?::[a-z0-9_]{1,40})?$/;

/**
 * Record a call a boundary refused outright (a secret, a local path, a listed term, an em dash, a destructive command;
 * B11 status `blocked`). The mission guard calls it after it denies the call; boundaries.ts never writes this table
 * (D13). Nothing about the call's content is kept: no subject, no preview, no checks, and `blocked_reason` is only
 * the label (anything that is not a label, such as a matched term, is stored as `blocked`). The recipient is scrubbed
 * for secrets and clipped like every other row. The same session blocked again on the same payload for the same
 * reason within 10 minutes reuses its row, so an agent retrying a refused call adds nothing. No notification is
 * queued: the agent was told why, and nothing is waiting for the person. Throws a TypeError on a missing session,
 * harness or payload hash, and writes nothing then.
 */
export function recordBlocked(
  db: Db,
  b: { session_id: string; harness: string; mission_id: string | null; call_id: string | null; call: OutboundCall; reason_label: string },
  now: number,
): ActionRow {
  if (!b || typeof b.session_id !== "string" || !b.session_id) throw new TypeError("A blocked call needs a session id.");
  if (typeof b.harness !== "string" || !b.harness) throw new TypeError("A blocked call needs a harness.");
  const call = b.call;
  if (!call || typeof call.payload_sha256 !== "string" || !SHA256.test(call.payload_sha256)) throw new TypeError("A blocked call needs the payload hash of its call.");
  const at = assertTime(now, "A blocked call");
  const channel: OutboundChannel = CHANNELS.has(call.channel) ? call.channel : "other";
  const operation = clean(call.operation, OPERATION_MAX) || "send";
  const recipient = clean(call.recipient_or_target, RECIPIENT_MAX) || "unknown recipient";
  const label = typeof b.reason_label === "string" && BLOCK_LABEL.test(b.reason_label) ? b.reason_label : "blocked";
  const missionId = typeof b.mission_id === "string" && b.mission_id ? b.mission_id : null;
  const callId = typeof b.call_id === "string" && b.call_id ? b.call_id : null;
  return tx(db, () => {
    const existing = stmt(
      db,
      `SELECT * FROM external_actions WHERE session_id = ? AND payload_sha256 = ? AND status = 'blocked' AND blocked_reason = ? AND ts > ?
       ORDER BY ts DESC, action_id LIMIT 1`,
    ).get(b.session_id, call.payload_sha256, label, at - BLOCKED_REPEAT_MS) as Raw | undefined;
    if (existing) return toRow(existing);
    let id = newActionId();
    while (stmt(db, "SELECT 1 FROM external_actions WHERE action_id = ?").get(id)) id = newActionId();
    stmt(
      db,
      `INSERT INTO external_actions (action_id, ts, updated_at, mission_id, session_id, harness, call_id, channel, operation,
         recipient_or_target, subject_or_summary, preview, checks_json, status, blocked_reason, payload_sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'blocked', ?, ?)`,
    ).run(id, at, at, missionId, b.session_id, b.harness, callId, channel, operation, recipient, label, call.payload_sha256);
    return toRow(stmt(db, "SELECT * FROM external_actions WHERE action_id = ?").get(id) as Raw);
  });
}
