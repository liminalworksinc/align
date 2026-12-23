// The External Action Ledger rows (PLAN B11, B2, B3): this module is the only writer of `external_actions` (D13). This
// file holds the PR 3 part, the hold path: a send or push that a boundary holds for the person's approval becomes a
// `pending_approval` row and one high notification; a person's signed approval turns it `approved`; the agent's next
// identical call takes the approval once; a person or an agent can deny it. A call a boundary refuses outright is
// recorded as `blocked` with a label only (recordBlocked). The PR 4 part, at the end of the file, is the ledger of
// calls that ran: recordActionResult (a tool result becomes a sent, drafted, failed or unconfirmed row, with the
// receipt receiptFrom finds), recordExternalAction (rows the Align CLI records itself), listActions and expireActions.
//
// States (B11): hold -> pending_approval (PENDING_TTL_MS, 24 h) -> approved (APPROVED_TTL_MS, 30 min, one retry) ->
// sent | failed | unconfirmed once the retry runs (recordActionResult); pending_approval -> denied or expired;
// unconsumed approved -> expired; consumed approved with no result after RETRY_MATCH_MS -> unconfirmed (expireActions
// makes those transitions and deletes rows after 180 days).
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
import { NOTIFY_BODY_MAX, ackNotifications, enqueueNotification, type CardSpec } from "./notify.ts";
import type { OutboundCall, OutboundChannel } from "./outbound.ts";
import { bytesShown } from "./send-screen.ts";
import { maskUser, redactSecrets, stripUnsafeText } from "./text-checks.ts";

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

/** A channel as a person names it ("Email", "GitHub pull request"); also ui/state.ts receipts. */
export const CHANNEL_LABELS: Readonly<Record<OutboundChannel, string>> = {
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
 * How the hold notification names a held call that is not one readable send (boundaries.ts commandCall, editCall):
 * title noun, the sentence that says what is held, and what did not happen. Any other operation is a send. An older
 * ledger may still hold an unchecked_call or an unread_call; both are refused now, not held.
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
export function holdRefusal(call: Pick<OutboundCall, "recipient_cut" | "by_reference" | "seal"> | null | undefined): string | null {
  if (call?.recipient_cut === true) return RECIPIENTS_TOO_LONG_TEXT;
  if (call?.by_reference === true) return BY_REFERENCE_TEXT;
  return call?.seal?.refusal ?? null;
}

/**
 * How the stored preview of a sealed send starts (send-seal.ts): every part of it follows, one line each. A preview made
 * from a call's own text never holds a line break, so it cannot pass for one.
 */
const SCREEN_LEAD = "What it sends:\n";

/** What the approval screen lists for a held send, one line per part, or null for a hold that is not a sealed send. */
export function sendScreenOf(row: Pick<ActionRow, "preview">): string | null {
  return row.preview?.startsWith(SCREEN_LEAD) ? row.preview.slice(SCREEN_LEAD.length) : null;
}

/** A held send's recipient with the address its settings give it. */
function recipientShown(call: OutboundCall): string {
  return call.seal?.target ? `${call.recipient_or_target} (${call.seal.target})` : call.recipient_or_target;
}

/** The subject with the names and sizes of the files the send reads: notices and the phone show no preview. */
function subjectShown(call: OutboundCall, subject: string | null): string | null {
  const files = call.seal?.files ?? [];
  if (!files.length) return subject;
  const list = files.map((f) => `${clean(maskUser(f.name), 60)}, ${bytesShown(f.bytes)}`).join("; ");
  const tail = `sends ${list.length <= 120 ? list : `${files.length} files`}`;
  return subject === null ? tail : `${clip(subject, SUBJECT_MAX - tail.length - 3)} (${tail})`;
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
 * `platform` win32, where no approval key exists (D21) and the phone remote cannot be used (it runs inside align-d,
 * which does not run on Windows yet, and `align remote slack setup` is refused there), it says the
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
  const recipient = clean(recipientShown(call), RECIPIENT_MAX) || "unknown recipient";
  const written = clean(call.subject_or_summary, SUBJECT_MAX) || null;
  const subject = subjectShown(call, written);
  // The preview of a sealed send lists every part of it. For any other hold it is the body: a text that only repeats the
  // subject (mail and gh list the subject first) is skipped.
  const texts = Array.isArray(call.texts) ? call.texts.filter((t): t is string => typeof t === "string" && t.trim() !== "") : [];
  const firstText = texts.find((t) => written === null || clean(t, SUBJECT_MAX) !== written) ?? texts[0];
  const preview = call.seal ? SCREEN_LEAD + call.seal.screen : firstText === undefined ? null : clean(firstText, PREVIEW_MAX) || null;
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
    // Windows (D21): no approval key, and the phone remote (PR 5) lives in align-d, which does not run there yet and
    // cannot be set up there. So only deny-action works, and the text promises no phone approval.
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
 * confirmation row, approved_at = now and approval_expires_at = now + APPROVED_TTL_MS, and acknowledges the notices
 * that asked for the decision (decidedNotices). The earlier held attempts of an approved push expire with it. 404 when
 * there is no such action; 409 when it is not a live pending hold, the payload differs, or the confirmation does not match.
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
    decidedNotices(db, row.action_id, at);
    endEarlierAttempts(db, row, "expired", at);
    return { ok: true, row: getAction(db, row.action_id) as ActionRow };
  });
}

/**
 * The person decided a held send, on whatever surface (a terminal, the phone, the local API): the notices that asked
 * for the decision are acknowledged in the same transaction. They leave the badge and the open alerts, and a row
 * still queued (held back by a call, or waiting for Slack) is not shown after the fact (planDelivery, acked).
 */
function decidedNotices(db: Db, action_id: string, at: number): void {
  ackNotifications(db, { action_id }, at);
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

/**
 * What makes two held attempts of a session the same send. A `git push`: the same push to the same place, whatever
 * commit it carries (send-seal.ts names it last), because a later attempt carries a newer one. Anything else: the same
 * payload, so two messages for one place are two sends.
 */
export const heldSendKey = (r: Pick<ActionRow, "action_id" | "session_id" | "channel" | "operation" | "recipient_or_target" | "subject_or_summary" | "payload_sha256">): string =>
  JSON.stringify(r.channel === "github_push" && r.operation === "git_push"
    ? [r.session_id, r.recipient_or_target.replace(/, commit [0-9a-f]{7,40}(?=\)?$)/, ""), r.subject_or_summary]
    : [r.session_id, r.payload_sha256 ?? r.action_id]);

/** The answer to a held push is also the answer to its earlier attempts, which carry an older commit: they stop waiting with it. */
function endEarlierAttempts(db: Db, row: ActionRow, status: "denied" | "expired", at: number): void {
  const held = stmt(db, "SELECT * FROM external_actions WHERE session_id = ? AND channel = ? AND operation = ? AND status = 'pending_approval' AND ts <= ?")
    .all(row.session_id, row.channel, row.operation, row.ts) as Raw[];
  for (const e of held.map(toRow)) {
    if (e.action_id === row.action_id || heldSendKey(e) !== heldSendKey(row)) continue;
    stmt(db, "UPDATE external_actions SET status = ?, updated_at = ? WHERE action_id = ?").run(status, at, e.action_id);
    decidedNotices(db, e.action_id, at);
  }
}

// ---- Deny and tokens -----------------------------------------------------------------------------------------------

/**
 * Deny a held send: pending_approval -> denied. Anyone may (tightening needs no proof, B10 rule 7), including for a
 * hold whose 24 hours ran out but that PR 4 has not marked expired yet. 404 when there is no such action, 409 when it
 * is not pending. The notices that asked for the decision are acknowledged with it (decidedNotices), and the earlier
 * attempts of a denied push are denied with it.
 */
export function denyAction(db: Db, action_id: string, now: number): { ok: true; row: ActionRow } | { ok: false; status: 404 | 409; error: string } {
  const at = assertTime(now, "A denial");
  return tx(db, () => {
    const row = getAction(db, action_id);
    if (!row) return NOT_FOUND;
    if (row.status !== "pending_approval") return notWaiting(row.status);
    const r = stmt(db, "UPDATE external_actions SET status = 'denied', updated_at = ? WHERE action_id = ? AND status = 'pending_approval'").run(at, row.action_id);
    if (Number(r.changes) !== 1) return notWaiting(row.status);
    decidedNotices(db, row.action_id, at);
    endEarlierAttempts(db, row, "denied", at);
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

// ---- PR 4: the ledger of calls that ran ----------------------------------------------------------------------------
//
// recordActionResult turns an outbound call's tool result into a ledger row (PLAN PR 4 task 3 has ingest call it for
// terminal shell, git and MCP rows); recordExternalAction records a send the Align CLI made itself; listActions reads
// the ledger; expireActions ends holds and approvals that ran out and deletes rows older than 180 days; receiptFrom
// finds the proof that a call went out (a URL or a channel-tagged id) in its output.

/** Rows older than this are deleted by expireActions (B11, B12). */
export const ACTIONS_RETENTION_MS = 180 * 24 * 3_600_000;
/** A tool result matches an approved row whose approval its retry consumed at most this long before (B11). */
export const RETRY_MATCH_MS = 10 * 60_000;
/** listActions returns at most this many rows, whatever limit it is given. */
export const LIST_ACTIONS_MAX = 500;
/** session_id and harness of the rows the Align CLI records itself (recordExternalAction, PR 6 --post-pr). */
export const CLI_ACTOR = "align-cli";
/** receiptFrom reads at most this much of a call's output, from its end. */
export const RECEIPT_SCAN_CHARS = 16 * 1024;
/** The fallback receipt (the first https URL) is looked for only in this much of the end of the output. */
export const RECEIPT_FALLBACK_CHARS = 4 * 1024;
/** Longest stored receipt; a longer one is not stored at all (a cut URL is not a receipt). */
const RECEIPT_MAX = 300;

const STATUSES: ReadonlySet<string> = new Set<ActionStatus>(["drafted", "pending_approval", "approved", "sent", "unconfirmed", "blocked", "failed", "denied", "expired"]);
/** Statuses of a row whose call ran and has a recorded result. */
const RAN: ReadonlySet<string> = new Set<ActionStatus>(["sent", "drafted", "failed", "unconfirmed"]);
/** Results that say for certain how a call ended; a later unconfirmed reading of the same call never replaces one. */
const SETTLED: ReadonlySet<string> = new Set<ActionStatus>(["sent", "drafted", "failed"]);

// ---- Receipts --------------------------------------------------------------------------------------------------------

/** Characters that end a URL inside output text (space, quotes, brackets, a backslash of an escaped JSON string). */
const URL_IN_TEXT = /https:\/\/[^\s"'<>`\\()[\]{}|^]+/gi;
const TRAILING_PUNCT = /[.,;:!?]+$/;

/**
 * An https URL as a receipt: a host name, no user name or password, no query string or fragment (a signed link keeps
 * its secret there), at most RECEIPT_MAX characters. Anything else, a file: or http: URL included, is null.
 */
function httpsReceipt(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw) return null;
  let u: URL;
  try {
    u = new URL(raw.replace(TRAILING_PUNCT, ""));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !u.hostname) return null;
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  const s = u.toString();
  return s.length <= RECEIPT_MAX ? s : null;
}

/** Every match of a global pattern in text (fresh state each call). */
function matchesOf(text: string, re: RegExp): RegExpExecArray[] {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  return [...text.matchAll(g)];
}

/** The last match of a pattern, or null. */
function lastMatch(text: string, re: RegExp): RegExpExecArray | null {
  const all = matchesOf(text, re);
  return all.length ? all[all.length - 1] : null;
}

const GH_OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const GH_REPO = "[A-Za-z0-9_.-]{1,100}";
const PR_URL = new RegExp(`https://github\\.com/(${GH_OWNER})/(${GH_REPO})/pull/(\\d{1,9})(?!\\d)`, "gi");
const PR_MERGED = new RegExp(`Merged pull request (?:(${GH_OWNER})/(${GH_REPO}))?#(\\d{1,9})(?!\\d)`, "g");

function prUrlOf(owner: string, repo: string, n: string): string | null {
  if (repo === "." || repo === "..") return null;
  return httpsReceipt(`https://github.com/${owner}/${repo}/pull/${Number(n)}`);
}

/** `gh pr create` and anything else that prints a pull request URL: the last one. */
function prUrlReceipt(text: string): string | null {
  const m = lastMatch(text, PR_URL);
  return m ? prUrlOf(m[1], m[2], m[3]) : null;
}

/** `gh pr merge`: "Merged pull request <owner>/<repo>#<n>" as the PR URL, or "#<n>" alone as github:#<n>. */
function prMergeReceipt(text: string): string | null {
  const m = lastMatch(text, PR_MERGED);
  if (!m) return null;
  return m[1] && m[2] ? prUrlOf(m[1], m[2], m[3]) : `github:#${Number(m[3])}`;
}

/**
 * A git remote as a receipt may show it: an https, http, ssh or git URL with its user name, password, query and
 * fragment removed, or an scp-style host:path with its user removed. A file: URL or a local path is null.
 */
function remoteForReceipt(raw: string): string | null {
  if (!raw || raw.length > 400 || /\s/.test(raw)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (!["https:", "http:", "ssh:", "git:"].includes(u.protocol) || !u.hostname) return null;
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  }
  // scp-like [user@]host:path. A one-letter host is a Windows drive (C:\repo), and a path never starts the text.
  const scp = /^(?:[^@/\\:]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(?!\/\/)([A-Za-z0-9_.~/-][^\s]*)$/.exec(raw);
  return scp ? `${scp[1]}:${scp[2]}` : null;
}

/** A pushed ref name as git prints it: plain ref characters only. */
const REF_NAME = /^[A-Za-z0-9._/+-]{1,200}$/;
/**
 * One ref line of `git push` output: a flag (space, + forced, * new), then old..new (or old...new) or [new branch],
 * [new tag] or [new reference], then `<src> -> <dst>`. Rejected and deleted refs and refs already up to date never match.
 */
const PUSH_REF = /^\s*[ +*]?\s*(?:([0-9a-f]{7,64})\.\.\.?([0-9a-f]{7,64})|\[new (?:branch|tag|reference)\])\s+(\S+)\s+->\s+(\S+)/;

/**
 * `git push`: a "To <remote>" line and an updated ref line under it, as git:<remote> <dst>[@<new sha, 7 hex>]. With
 * the call's branch, the ref pushed to that branch wins (one command can push twice); else the first updated ref. The
 * remote's credentials are removed; a local remote gives no receipt.
 */
function gitPushReceipt(text: string, hint: ReceiptHint = {}): string | null {
  const lines = text.split("\n");
  const branch = typeof hint.branch === "string" && hint.branch ? hint.branch : null;
  let first: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const to = /^To (\S+)\s*$/.exec(lines[i]);
    if (!to) continue;
    const remote = remoteForReceipt(to[1]);
    if (!remote) continue;
    for (let j = i + 1; j < lines.length && !/^To \S/.test(lines[j]); j++) {
      const ref = PUSH_REF.exec(lines[j]);
      if (!ref || !REF_NAME.test(ref[4])) continue;
      const receipt = `git:${remote} ${ref[4]}${ref[2] ? `@${ref[2].slice(0, 7)}` : ""}`;
      if (branch === null) return receipt;
      if (ref[4] === branch || ref[4] === `refs/heads/${branch}` || ref[4] === `refs/tags/${branch}`) return receipt;
      first ??= receipt;
    }
  }
  return first;
}

/** An optional backslash before a quote: the JSON may itself sit inside an escaped JSON string. */
const Q = '\\\\?"';
const GMAIL_ID = new RegExp(`${Q}id${Q}\\s*:\\s*${Q}([A-Za-z0-9_-]{6,64})${Q}`, "g");
const GMAIL_THREAD = new RegExp(`${Q}threadId${Q}\\s*:\\s*${Q}([A-Za-z0-9_-]{6,64})${Q}`, "g");

/** A Gmail-style message ("id" next to a "threadId"): gmail:<the id nearest the threadId>. */
function gmailReceipt(text: string): string | null {
  const thread = lastMatch(text, GMAIL_THREAD);
  if (!thread) return null;
  let best: { id: string; d: number } | null = null;
  for (const m of matchesOf(text, GMAIL_ID)) {
    const d = Math.abs(m.index - thread.index);
    if (!best || d < best.d) best = { id: m[1], d };
  }
  return best ? `gmail:${best.id}` : null;
}

/** A Google Drive or Docs link (a created file's webViewLink): the last one. */
function driveReceipt(text: string): string | null {
  const urls = matchesOf(text, URL_IN_TEXT).map((m) => m[0]).filter((u) => /^https:\/\/(?:drive|docs)\.google\.com\//i.test(u));
  return urls.length ? httpsReceipt(urls[urls.length - 1]) : null;
}

const SLACK_PERMALINK = /https:\/\/[A-Za-z0-9-]{1,63}\.slack\.com\/archives\/[A-Z0-9]{6,20}\/p\d{10,20}/g;
const SLACK_CHANNEL = new RegExp(`${Q}channel${Q}\\s*:\\s*${Q}([A-Z0-9]{6,20})${Q}`, "g");
const SLACK_TS = new RegExp(`${Q}ts${Q}\\s*:\\s*${Q}(\\d{9,11}\\.\\d{1,8})${Q}`, "g");

/** Slack: a message permalink, else a "ts" with its "channel" as slack:<channel>/<ts>. */
function slackReceipt(text: string): string | null {
  const link = lastMatch(text, SLACK_PERMALINK);
  if (link) return httpsReceipt(link[0]);
  const ts = lastMatch(text, SLACK_TS);
  const channel = lastMatch(text, SLACK_CHANNEL);
  return ts && channel ? `slack:${channel[1]}/${ts[1]}` : null;
}

const NPM_PUBLISHED = /^\+ ((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]{0,213})@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]{1,64})?)\s*$/gm;

/** `npm publish`: the "+ <package>@<version>" line, as npm:<package>@<version>. */
function npmReceipt(text: string): string | null {
  const m = lastMatch(text, NPM_PUBLISHED);
  return m ? `npm:${m[1]}@${m[2]}` : null;
}

/** `gcloud ... create`: the resource link in "Created [https://...]". */
function gcloudReceipt(text: string): string | null {
  const m = lastMatch(text, /Created \[(https:\/\/[^\]\s]+)\]/g);
  return m ? httpsReceipt(m[1]) : null;
}

/** The first https URL in the text (the fallback, used on the last RECEIPT_FALLBACK_CHARS only). */
function firstUrlReceipt(text: string): string | null {
  for (const m of matchesOf(text, URL_IN_TEXT)) {
    const r = httpsReceipt(m[0]);
    if (r) return r;
  }
  return null;
}

/** What receiptFrom may know about the call besides its channel: the branch a push names. */
export interface ReceiptHint { readonly branch?: string | null }
type Extractor = (text: string, hint: ReceiptHint) => string | null;
/**
 * The receipt shapes each channel's calls print, tried in order before the fallback. Other channels' shapes are not
 * tried: an email that quotes a pull request URL is not a pull request.
 */
const CHANNEL_RECEIPTS: Readonly<Partial<Record<OutboundChannel, readonly Extractor[]>>> = {
  github_pr: [prUrlReceipt, prMergeReceipt],
  github_push: [gitPushReceipt],
  email: [gmailReceipt],
  gdrive: [driveReceipt],
  slack: [slackReceipt],
  chat: [slackReceipt],
  package_registry: [npmReceipt],
  cloud_vm: [gcloudReceipt],
  deploy: [gcloudReceipt],
};

/**
 * Channels whose own shape is the only proof: a push that updated no ref (rejected, up to date, a dry run) sent nothing,
 * and the remote URL its "To" line prints is not a receipt.
 */
const NO_FALLBACK: ReadonlySet<OutboundChannel> = new Set<OutboundChannel>(["github_push"]);

/** A channel-tagged id: its tag, then text with no space except the one between a git remote and its ref. */
const TAGGED = /^(?:gmail:[A-Za-z0-9_-]+|slack:[A-Z0-9]+\/\d+\.\d+|npm:\S+@\S+|github:#\d+|git:\S+ \S+)$/;

/**
 * A receipt as stored: an https URL (httpsReceipt) or a channel-tagged id, unchanged by the scrub every stored string
 * gets (a receipt the scrub would change carries something secret-shaped, so it is not stored), at most RECEIPT_MAX
 * characters, and never a file: URL or a local path. Null otherwise.
 */
export function safeReceipt(receipt: string | null | undefined): string | null {
  if (typeof receipt !== "string" || !receipt || receipt.length > RECEIPT_MAX) return null;
  if (/file:/i.test(receipt)) return null;
  const ok = /^https:\/\//i.test(receipt) ? httpsReceipt(receipt) === receipt : TAGGED.test(receipt);
  return ok && clean(receipt, RECEIPT_MAX) === receipt ? receipt : null;
}

/**
 * The receipt in a call's output, or null: reads the last RECEIPT_SCAN_CHARS characters with terminal escapes and
 * control characters removed, tries the shapes of the call's channel (CHANNEL_RECEIPTS: a GitHub pull request URL;
 * `gh pr merge`'s "Merged pull request <o>/<r>#<n>"; `git push`'s "To <remote>" and ref line, credentials removed; a
 * Gmail-style "id" with "threadId"; a Drive or Docs link; a Slack permalink or "ts" with "channel"; `npm publish`'s
 * "+ <pkg>@<ver>"; gcloud's "Created [https://...]"), then (except for a git push, NO_FALLBACK) the first https URL
 * in the last RECEIPT_FALLBACK_CHARS.
 * `hint` (an addition to the B11 signature) carries the call's branch, so each push of `git push a x && git push b y`
 * gets its own ref line.
 * The result is an https URL or a channel-tagged id (gmail:, slack:, npm:, github:#, git:) that safeReceipt accepts;
 * file: URLs and local paths are never returned.
 */
export function receiptFrom(channel: OutboundChannel, output: string | null, hint: ReceiptHint = {}): string | null {
  if (typeof output !== "string" || !output) return null;
  const text = stripUnsafeText(output.slice(-RECEIPT_SCAN_CHARS), true);
  for (const extract of CHANNEL_RECEIPTS[channel] ?? []) {
    const r = safeReceipt(extract(text, hint ?? {}));
    if (r) return r;
  }
  return NO_FALLBACK.has(channel) ? null : safeReceipt(firstUrlReceipt(text.slice(-RECEIPT_FALLBACK_CHARS)));
}

/** The pull request number in a GitHub pull request URL receipt, or null. */
function prNumberOf(receipt: string | null): number | null {
  const m = receipt ? /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d{1,9})$/.exec(receipt) : null;
  return m ? Number(m[1]) : null;
}

// ---- Results ---------------------------------------------------------------------------------------------------------

/** The stored, scrubbed form of a call's description (the same cleaning and caps as a hold). */
function storedCall(call: OutboundCall): { channel: OutboundChannel; operation: string; recipient: string; subject: string | null; preview: string | null } {
  const channel: OutboundChannel = CHANNELS.has(call.channel) ? call.channel : "other";
  const operation = clean(call.operation, OPERATION_MAX) || "send";
  const recipient = clean(call.recipient_or_target, RECIPIENT_MAX) || "unknown recipient";
  const subject = clean(call.subject_or_summary, SUBJECT_MAX) || null;
  const texts = Array.isArray(call.texts) ? call.texts.filter((t): t is string => typeof t === "string" && t.trim() !== "") : [];
  const firstText = texts.find((t) => subject === null || clean(t, SUBJECT_MAX) !== subject) ?? texts[0];
  const preview = firstText === undefined ? null : clean(firstText, PREVIEW_MAX) || null;
  return { channel, operation, recipient, subject, preview };
}

/** B11 status of a result: ok is drafted (a draft) or sent; error is failed; unconfirmed is sent only with a receipt. */
function resultStatus(status: "ok" | "error" | "unconfirmed", hasReceipt: boolean, draft: boolean): ActionStatus {
  if (status === "error") return "failed";
  if (status === "unconfirmed" && !hasReceipt) return "unconfirmed";
  return draft ? "drafted" : "sent";
}

/**
 * The row an earlier reading of this same call wrote: same session and call id, a call that ran (a result is recorded,
 * or it is the approved row its retry consumed), and the same payload hash, else the same channel, operation and
 * target (the hook and the transcript can read a call's arguments differently). Holds, blocked and denied calls never
 * ran, so they never match. A row an earlier call of the same event already took (`taken`: one shell command can make
 * several sends under one call id, `a && b`) is another call and never matches, so each send keeps its own row.
 */
function rowForCall(db: Db, session_id: string, call_id: string, call: OutboundCall, shown: ReturnType<typeof storedCall>, taken: ReadonlySet<string>): ActionRow | null {
  const base = baseCallId(call_id);
  const rows = (stmt(
    db,
    `SELECT * FROM external_actions WHERE session_id = ? AND (call_id = ? OR call_id = ? OR (call_id >= ? AND call_id < ?))
     ORDER BY ts DESC, action_id LIMIT 16`,
  ).all(session_id, call_id, base, `${base}#`, `${base}$`) as Raw[])
    .map(toRow)
    .filter((r) => !taken.has(r.action_id) && (RAN.has(r.status) || (r.status === "approved" && r.approval_consumed_at !== null)));
  const exact = rows.filter((r) => r.call_id === call_id);
  // A row of the same tool call under its other id form (the hook's raw id against a per-item "<id>#<i>") is the
  // same send only when the payload hash agrees: two sends of one command never share a hash.
  const related = rows.filter((r) => r.call_id !== call_id && r.call_id !== null && baseCallId(r.call_id) === base);
  return exact.find((r) => r.payload_sha256 === call.payload_sha256)
    ?? exact.find((r) => sameSend(r, shown))
    ?? related.find((r) => r.payload_sha256 === call.payload_sha256)
    // A result is read without the files and the address its approval was bound to, so its hash differs from the
    // approved row's: the approval this same tool call spent is found by what it sends and to whom.
    ?? related.find((r) => r.status === "approved" && sameSend(r, shown))
    ?? null;
}

/** Whether a row is the same operation to the same recipient, the address a hold adds to the recipient aside. */
function sameSend(r: ActionRow, shown: ReturnType<typeof storedCall>): boolean {
  return r.channel === shown.channel && r.operation === shown.operation
    && (r.recipient_or_target === shown.recipient || r.recipient_or_target.startsWith(`${shown.recipient} (`));
}

/**
 * The tool call id an item id names: "<id>#<i>" (handler.ts callIdFor and tailer.ts give each item of a tool call with
 * several items, `git push ... | tee push.log`, its own id) is "<id>", the id PreToolUse saw and an approval was
 * consumed under (takeApproval). Any other id is returned as it is.
 */
function baseCallId(call_id: string): string {
  const m = /^(.*)#\d+$/.exec(call_id);
  return m && m[1] !== "" ? m[1] : call_id;
}

/**
 * The approved row whose approval this result's call consumed: same session and payload hash, still `approved` (no
 * result recorded yet), consumed within RETRY_MATCH_MS before the result. A row whose consuming call had a different
 * tool call id than this result is another call and is skipped. Ids are compared as tool call ids (baseCallId): the
 * approval is consumed under the id PreToolUse saw, and the result of a command with several items arrives as
 * "<id>#<i>".
 */
function retryRowFor(db: Db, session_id: string, payload_sha256: string, call_id: string | null, at: number, taken: ReadonlySet<string>): ActionRow | null {
  const rows = (stmt(
    db,
    `SELECT * FROM external_actions WHERE session_id = ? AND payload_sha256 = ? AND status = 'approved'
       AND approval_consumed_at IS NOT NULL AND approval_consumed_at > ?
     ORDER BY approval_consumed_at DESC, action_id LIMIT ${CANDIDATES_MAX}`,
  ).all(session_id, payload_sha256, at - RETRY_MATCH_MS) as Raw[]).map(toRow);
  const base = call_id === null ? null : baseCallId(call_id);
  return rows.find((r) => !taken.has(r.action_id) && (r.call_id === null || base === null || baseCallId(r.call_id) === base)) ?? null;
}

/** Record the pull request number a receipt names on the session that opened or merged it (B3). */
function notePrNumber(db: Db, session_id: string, receipt: string | null): void {
  const n = prNumberOf(receipt);
  if (n !== null) stmt(db, "UPDATE sessions SET pr_number = ? WHERE session_id = ? AND (pr_number IS NULL OR pr_number <> ?)").run(n, session_id, n);
}

/**
 * Record the result of an outbound call that ran (B11, PLAN PR 4 task 2). Status: `ok` is `drafted` for a draft and
 * `sent` otherwise; `error` is `failed`; `unconfirmed` is `sent` (or `drafted`) only when the output holds a receipt,
 * else `unconfirmed`. The receipt comes from receiptFrom (none for an error). The row is found, in order: the row an
 * earlier reading of the same call wrote (same session and call id, rowForCall), so the hook and then the transcript
 * reader give one row; the approved row this call's retry consumed in the last RETRY_MATCH_MS (retryRowFor), which
 * becomes the sent or failed row; else a new row, scrubbed and clipped like a hold (recipient 300, subject 200,
 * preview 300 characters). A hold (`pending_approval`), a `blocked` or `denied` row and an unused approval are never
 * matched: those calls never ran. A later `unconfirmed` reading never replaces a settled `sent`, `drafted` or `failed`,
 * and a receipt once found is kept. A pull request URL receipt of a github_pr call sets sessions.pr_number for that
 * session. Returns the row, or null for input that is not an outbound call result (no call or payload hash, no session
 * or harness, an unknown status or time); never throws for such input, since it runs inside ingest. `taken` holds the
 * rows earlier calls of the same event matched or wrote (the caller passes one set per event): those are never matched
 * again, and this call's row is added to it.
 */
export function recordActionResult(
  db: Db,
  r: { session_id: string; harness: string; mission_id: string | null; call_id: string | null; call: OutboundCall; status: "ok" | "error" | "unconfirmed"; output: string | null; ts: number },
  taken: Set<string> = new Set(),
): ActionRow | null {
  if (!r || typeof r !== "object") return null;
  const call = r.call;
  if (!call || typeof call !== "object" || typeof call.payload_sha256 !== "string" || !SHA256.test(call.payload_sha256)) return null;
  if (call.class !== "send" && call.class !== "draft" && call.class !== "public_push") return null;
  if (typeof r.session_id !== "string" || !r.session_id || typeof r.harness !== "string" || !r.harness) return null;
  if (r.status !== "ok" && r.status !== "error" && r.status !== "unconfirmed") return null;
  if (typeof r.ts !== "number" || !Number.isFinite(r.ts)) return null;
  const at = Math.floor(r.ts);
  const shown = storedCall(call);
  const draft = call.class === "draft";
  const found = r.status === "error" ? null : receiptFrom(shown.channel, typeof r.output === "string" ? r.output : null, { branch: call.branch });
  const missionId = typeof r.mission_id === "string" && r.mission_id ? r.mission_id : null;
  const callId = typeof r.call_id === "string" && r.call_id ? r.call_id : null;

  return tx(db, () => {
    const prior = (callId ? rowForCall(db, r.session_id, callId, call, shown, taken) : null) ?? retryRowFor(db, r.session_id, call.payload_sha256, callId, at, taken);
    let id: string;
    let receipt: string | null;
    if (prior) {
      id = prior.action_id;
      receipt = found ?? prior.receipt_url;
      let status = resultStatus(r.status, receipt !== null, draft);
      if (r.status === "unconfirmed" && SETTLED.has(prior.status)) status = prior.status;
      stmt(
        db,
        `UPDATE external_actions SET status = ?, receipt_url = ?, call_id = COALESCE(?, call_id), mission_id = COALESCE(mission_id, ?),
           updated_at = MAX(updated_at, ?)
         WHERE action_id = ?`,
      ).run(status, receipt, callId, missionId, at, id);
    } else {
      receipt = found;
      id = newActionId();
      while (stmt(db, "SELECT 1 FROM external_actions WHERE action_id = ?").get(id)) id = newActionId();
      stmt(
        db,
        `INSERT INTO external_actions (action_id, ts, updated_at, mission_id, session_id, harness, call_id, channel, operation,
           recipient_or_target, subject_or_summary, preview, checks_json, status, blocked_reason, receipt_url, payload_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      ).run(id, at, at, missionId, r.session_id, r.harness, callId, shown.channel, shown.operation, shown.recipient, shown.subject, shown.preview,
        resultStatus(r.status, receipt !== null, draft), receipt, call.payload_sha256);
    }
    if (shown.channel === "github_pr") notePrNumber(db, r.session_id, receipt);
    taken.add(id);
    return getAction(db, id);
  });
}

/**
 * Record a send the Align CLI made itself (PR 6 `--post-pr`): session_id and harness are CLI_ACTOR ("align-cli").
 * Strings are scrubbed and clipped like every other row; an https receipt loses its user, query and fragment, and a
 * receipt that safeReceipt refuses (a file: URL, a local path, anything secret-shaped) is not stored; a failed send
 * keeps no receipt. Throws a TypeError on an unknown channel or status, a payload hash that is not 64 lower-case hex,
 * or a missing time, and writes nothing then.
 */
export function recordExternalAction(
  db: Db,
  row: { channel: OutboundChannel; operation: string; recipient_or_target: string; subject_or_summary: string | null; status: "sent" | "failed"; receipt_url: string | null; payload_sha256: string; mission_id: string | null },
  now: number,
): ActionRow {
  if (!row || !CHANNELS.has(row.channel)) throw new TypeError("A recorded action needs a known channel.");
  if (row.status !== "sent" && row.status !== "failed") throw new TypeError("A recorded action is sent or failed.");
  if (typeof row.payload_sha256 !== "string" || !SHA256.test(row.payload_sha256)) throw new TypeError("A recorded action needs the sha256 of what it sent.");
  const at = assertTime(now, "A recorded action");
  const operation = clean(row.operation, OPERATION_MAX) || "send";
  const recipient = clean(row.recipient_or_target, RECIPIENT_MAX) || "unknown recipient";
  const subject = clean(row.subject_or_summary, SUBJECT_MAX) || null;
  // An https receipt is stored in its plain form (no user, query or fragment), like every receipt receiptFrom finds.
  const given = typeof row.receipt_url === "string" && /^https:\/\//i.test(row.receipt_url) ? httpsReceipt(row.receipt_url) : row.receipt_url;
  const receipt = row.status === "sent" ? safeReceipt(given) : null;
  const missionId = typeof row.mission_id === "string" && row.mission_id ? row.mission_id : null;
  return tx(db, () => {
    let id = newActionId();
    while (stmt(db, "SELECT 1 FROM external_actions WHERE action_id = ?").get(id)) id = newActionId();
    stmt(
      db,
      `INSERT INTO external_actions (action_id, ts, updated_at, mission_id, session_id, harness, call_id, channel, operation,
         recipient_or_target, subject_or_summary, preview, checks_json, status, blocked_reason, receipt_url, payload_sha256)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
    ).run(id, at, at, missionId, CLI_ACTOR, CLI_ACTOR, row.channel, operation, recipient, subject, row.status, receipt, row.payload_sha256);
    return getAction(db, id) as ActionRow;
  });
}

// ---- Reading and housekeeping ----------------------------------------------------------------------------------------

/**
 * When a row's outcome happened. A send, draft or failure is dated by its result (updated_at): a held send keeps its
 * hold time in ts when its approved retry is sent (recordActionResult updates the held row), so a send held yesterday
 * and sent today is today's send. Any other row by ts. Readers that list results by when they happened (the update's
 * window, Mission Control's receipts) read from RESULT_LOOKBACK_MS before their start and filter on this.
 */
export function resultAt(r: Pick<ActionRow, "status" | "ts" | "updated_at">): number {
  const ts = Number(r.ts);
  return r.status === "sent" || r.status === "drafted" || r.status === "failed" ? Math.max(ts, Number(r.updated_at) || 0) : ts;
}

/**
 * How long before its result a held row is made, in the usual course: a hold waits up to PENDING_TTL_MS, its approval is
 * used within APPROVED_TTL_MS, and the retry's result is read within RETRY_MATCH_MS. (A result read much later for an
 * `unconfirmed` row can fall outside it; such a row then shows under the window of its hold.)
 */
export const RESULT_LOOKBACK_MS = PENDING_TTL_MS + APPROVED_TTL_MS + RETRY_MATCH_MS;

export type ActionFilter = { mission_id?: string; session_id?: string; repo_root?: string; since: number; status?: ActionStatus[]; channel?: OutboundChannel; limit: number };

/**
 * The SQL text and parameters listActions runs for a filter, or null when the filter can match nothing (an empty or
 * unknown status list, an unknown channel). Throws TypeError without a since time or a limit. Exported so the query
 * plan test explains the real text.
 */
export function listActionsQuery(f: ActionFilter): { sql: string; args: (string | number)[] } | null {
  if (!f || typeof f.since !== "number" || !Number.isFinite(f.since)) throw new TypeError("Listing actions needs a since time.");
  if (typeof f.limit !== "number" || !Number.isFinite(f.limit)) throw new TypeError("Listing actions needs a limit.");
  const limit = Math.min(LIST_ACTIONS_MAX, Math.max(1, Math.floor(f.limit)));
  const where = ["ts >= ?"];
  const args: (string | number)[] = [Math.floor(f.since)];
  if (f.mission_id !== undefined) {
    where.push("mission_id = ?");
    args.push(String(f.mission_id));
  }
  if (f.session_id !== undefined) {
    where.push("session_id = ?");
    args.push(String(f.session_id));
  }
  if (f.repo_root !== undefined) {
    where.push("session_id IN (SELECT session_id FROM sessions WHERE repo_root = ?)");
    args.push(String(f.repo_root));
  }
  if (f.status !== undefined) {
    const statuses = [...new Set((Array.isArray(f.status) ? f.status : []).filter((s) => typeof s === "string" && STATUSES.has(s)))];
    if (!statuses.length) return null;
    where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    args.push(...statuses);
  }
  if (f.channel !== undefined) {
    if (!CHANNELS.has(f.channel)) return null;
    where.push("channel = ?");
    args.push(f.channel);
  }
  return { sql: `SELECT * FROM external_actions WHERE ${where.join(" AND ")} ORDER BY ts DESC, action_id DESC LIMIT ?`, args: [...args, limit] };
}

/**
 * Ledger rows newest first (ts, then action id), at or after `since`, filtered by mission, session, repository (the
 * rows of sessions whose repo_root is this folder; an addition to B11 for the align_sent_log fallback scope), statuses
 * and channel. limit is clamped to 1..LIST_ACTIONS_MAX. An empty status list, or only unknown statuses or an unknown
 * channel, matches nothing. Reads through the ext_actions_* indexes (mission, status, session and ts). Throws a
 * TypeError when `since` or `limit` is not a number.
 */
export function listActions(db: Db, f: ActionFilter): ActionRow[] {
  const q = listActionsQuery(f);
  if (q === null) return [];
  return (stmt(db, q.sql).all(...q.args) as Raw[]).map(toRow);
}

/**
 * Ledger rows whose outcome (resultAt) is at or after `f.since`, newest outcome first (then action id), at most
 * `f.limit`: the read starts RESULT_LOOKBACK_MS before `since`, so a send held before the window and sent inside it is
 * listed, under the time it was sent (align sent and align_sent_log; R1-26). `more`: more rows matched than `limit`, or
 * the read hit LIST_ACTIONS_MAX so some may be missing.
 */
export function listActionsByResult(db: Db, f: ActionFilter): { rows: ActionRow[]; more: boolean } {
  if (!f || typeof f.since !== "number" || !Number.isFinite(f.since)) throw new TypeError("Listing actions needs a since time.");
  if (typeof f.limit !== "number" || !Number.isFinite(f.limit)) throw new TypeError("Listing actions needs a limit.");
  const limit = Math.min(LIST_ACTIONS_MAX, Math.max(1, Math.floor(f.limit)));
  const read = listActions(db, { ...f, since: f.since - RESULT_LOOKBACK_MS, limit: LIST_ACTIONS_MAX });
  const rows = read
    .filter((r) => resultAt(r) >= f.since)
    .sort((a, b) => resultAt(b) - resultAt(a) || (a.action_id < b.action_id ? 1 : a.action_id > b.action_id ? -1 : 0));
  return { rows: rows.slice(0, limit), more: rows.length > limit || read.length >= LIST_ACTIONS_MAX };
}

/**
 * Ledger housekeeping (B11, B12), run by compactor.ts pruneMissionControl on align-d's sweep: rows older than
 * ACTIONS_RETENTION_MS (180 days, by ts) are deleted; a hold (`pending_approval`) whose PENDING_TTL_MS ran out from
 * its own ts, and an approval nobody used (`approved`, not consumed) whose APPROVED_TTL_MS ran out from approved_at,
 * become `expired`. An approval a retry consumed whose result never came (no tool result was read for that call within
 * RETRY_MATCH_MS of the retry: the harness died, or its result was lost) becomes `unconfirmed`: the call may have run,
 * so it is no longer shown as waiting for the person, and a result read later for its call id still settles it
 * (rowForCall matches an unconfirmed row). approval_expires_at is never read (it holds the phone token's expiry,
 * setApprovalToken). No other status changes: `blocked`, `denied` and results stay as they are. Returns how many rows
 * expired (consumed approvals moved to unconfirmed included) and were deleted.
 */
export function expireActions(db: Db, now: number): { expired: number; pruned: number } {
  const at = assertTime(now, "Expiring actions");
  return tx(db, () => {
    const pruned = Number(stmt(db, "DELETE FROM external_actions WHERE ts < ?").run(at - ACTIONS_RETENTION_MS).changes);
    const holds = Number(stmt(db, "UPDATE external_actions SET status = 'expired', updated_at = ? WHERE status = 'pending_approval' AND ts <= ?").run(at, at - PENDING_TTL_MS).changes);
    const approvals = Number(
      stmt(db, "UPDATE external_actions SET status = 'expired', updated_at = ? WHERE status = 'approved' AND approval_consumed_at IS NULL AND approved_at <= ?")
        .run(at, at - APPROVED_TTL_MS).changes,
    );
    const orphaned = Number(
      stmt(db, "UPDATE external_actions SET status = 'unconfirmed', updated_at = MAX(updated_at, ?) WHERE status = 'approved' AND approval_consumed_at IS NOT NULL AND approval_consumed_at <= ?")
        .run(at, at - RETRY_MATCH_MS).changes,
    );
    return { expired: holds + approvals + orphaned, pruned };
  });
}
