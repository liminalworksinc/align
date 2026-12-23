// The hold path of the External Action Ledger (engine/actions.ts, PR 3 part of B11): a held send becomes a
// pending_approval row and one notification, a person's signed approval turns it approved, the next identical call
// takes it once, and anyone can deny it. Every session, mission, recipient, payload and approval in this file is
// SYNTHETIC (example.test addresses, ses_synthetic_* sessions); proofs come from the shared fake approval port and fake
// verifier, so no approval window opens and no real key is read.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  approveActionRow, consumeApproval, denyAction, findApprovedForRetry, getAction, newActionId, openPendingAction, recordBlocked, setApprovalToken,
  takeApproval, type ActionRow, type CheckResult,
} from "../../src/supervision/engine/actions.ts";
import {
  bindConfirmation, nullProofVerifier, recordConfirmation, relaxWhat, type ApprovalMethod, type HumanActor, type RelaxRequest, type RemoteKind,
} from "../../src/supervision/engine/confirm.ts";
import { APPROVED_TTL_MS, PENDING_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { payloadSha256, type OutboundCall } from "../../src/supervision/engine/outbound.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const MIN = 60_000;
const SESSION = "ses_synthetic_hold_1";
const OTHER_SESSION = "ses_synthetic_hold_2";
const MISSION = "ms_0000aaaa0000aaaa";
const CHECKS: CheckResult[] = [{ check: "secrets", result: "pass" }, { check: "terms", result: "pass" }];

/** A synthetic Gmail-style send, hashed the way outbound.ts hashes it. */
function emailCall(over: Partial<Record<keyof OutboundCall, unknown>> = {}): OutboundCall {
  const merged = {
    class: "send",
    channel: "email",
    operation: "send_message",
    source: "mcp",
    server: "synthetic_gmail",
    tool: "send_message",
    recipient_or_target: "person@example.test",
    subject_or_summary: "Weekly status (synthetic)",
    texts: ["Synthetic body text for a held send."],
    args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text for a held send." },
    confidence: "high",
    force: false,
    remote: null,
    branch: null,
    ...over,
  } as unknown as OutboundCall;
  return { ...merged, payload_sha256: typeof over.payload_sha256 === "string" ? over.payload_sha256 : payloadSha256(merged) };
}

function hold(db: Db, now: number, o: { session?: string; call?: OutboundCall; call_id?: string | null; mission?: string | null; checks?: CheckResult[]; platform?: NodeJS.Platform } = {}): ActionRow {
  return openPendingAction(db, {
    session_id: o.session ?? SESSION,
    harness: "claude-code",
    mission_id: o.mission === undefined ? MISSION : o.mission,
    call_id: o.call_id === undefined ? "call_synthetic_1" : o.call_id,
    call: o.call ?? emailCall(),
    checks: o.checks ?? CHECKS,
    reason: "require_approval_external_send",
  }, now, o.platform ?? "darwin");
}

/** A recorded approval for exactly this row (or for `what` when given), as the relax path records it. */
async function approval(db: Db, row: ActionRow, now: number, o: { actor?: HumanActor; via?: RemoteKind | null; method?: ApprovalMethod; payload?: string; deviceId?: string } = {}): Promise<string> {
  const req: RelaxRequest = {
    kind: "action_approve",
    what: relaxWhat("action_approve", { action_id: row.action_id, payload_sha256: o.payload ?? (row.payload_sha256 as string) }),
    statement: "Send the held email to person@example.test? Approve only what you started.",
  };
  const actor = o.actor ?? "human_cli";
  const method = o.method ?? (actor === "human_remote" ? "remote_token" : "touch_id");
  const proof = await fakeApprovalPort({ method, now: () => now, deviceId: o.deviceId }).confirm(req);
  assert.ok(!("refused" in proof));
  return recordConfirmation(db, req, proof, actor, o.via ?? null, fakeVerifier({ deviceId: o.deviceId }), now);
}

/** Hold, record an approval and approve the row: the state after `align approve-action`. */
async function approved(db: Db, now: number, o: { session?: string; call?: OutboundCall } = {}): Promise<{ row: ActionRow; hc: string }> {
  const row = hold(db, now, o);
  const hc = await approval(db, row, now);
  const r = approveActionRow(db, row.action_id, row.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, now);
  assert.ok(r.ok, JSON.stringify(r));
  return { row: r.row, hc };
}

const count = (db: Db, sql: string, ...args: (string | number)[]): number => Number((db.prepare(sql).get(...args) as { n: number }).n);
interface NotifRow { notif_id: string; dedupe_key: string; source_type: string; severity: string; channel: string; action_id: string | null; mission_id: string | null; title: string; body: string; card_json: string | null }
const notifications = (db: Db): NotifRow[] => db.prepare("SELECT * FROM notifications ORDER BY created_at, notif_id").all() as unknown as NotifRow[];

test("newActionId: ea_ and 12 hex, different every time", () => {
  const ids = new Set(Array.from({ length: 200 }, () => newActionId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^ea_[0-9a-f]{12}$/);
});

test("a hold writes one pending_approval row and one high desktop notification with an approval card", () => {
  const { db } = tmpDb();
  const call = emailCall();
  const row = hold(db, MC_T0);
  assert.match(row.action_id, /^ea_[0-9a-f]{12}$/);
  assert.deepEqual(
    { ...row },
    {
      action_id: row.action_id, ts: MC_T0, updated_at: MC_T0, mission_id: MISSION, session_id: SESSION, harness: "claude-code",
      call_id: "call_synthetic_1", channel: "email", operation: "send_message", recipient_or_target: "person@example.test",
      subject_or_summary: "Weekly status (synthetic)", preview: "Synthetic body text for a held send.",
      checks_json: JSON.stringify(CHECKS), status: "pending_approval", blocked_reason: "require_approval_external_send", receipt_url: null,
      payload_sha256: call.payload_sha256, approval_token_hash: null, approval_expires_at: MC_T0 + PENDING_TTL_MS, approval_consumed_at: null,
      approval_proof_id: null, approved_by: null, approval_method: null, approved_via: null, approved_at: null,
    },
  );
  assert.deepEqual(getAction(db, row.action_id), row);
  const notes = notifications(db);
  assert.equal(notes.length, 1);
  const n = notes[0];
  assert.equal(n.dedupe_key, `ea:${row.action_id}`);
  assert.equal(n.source_type, "boundary_approval");
  assert.equal(n.severity, "high");
  assert.equal(n.channel, "desktop");
  assert.equal(n.action_id, row.action_id);
  assert.equal(n.mission_id, MISSION);
  assert.match(n.body, new RegExp(`align approve-action ${row.action_id}`));
  assert.match(n.body, new RegExp(`align deny-action ${row.action_id}`));
  assert.match(n.body, /Nothing was sent/);
  assert.doesNotMatch(`${n.title} ${n.body}`, /[\u2013\u2014]/);
  const card = JSON.parse(n.card_json as string);
  assert.deepEqual(card, {
    action_kind: "external_action",
    action_id: row.action_id,
    payload_sha256: call.payload_sha256,
    buttons: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }],
    checks: ["secrets: pass", "terms: pass"],
  });
  assert.ok(!/token/i.test(n.card_json as string), "a card never carries a token");
});

test("the same call held again before an answer reuses the row; a new session, payload or day makes a new one", () => {
  const { db } = tmpDb();
  const first = hold(db, MC_T0);
  const again = hold(db, MC_T0 + 5 * MIN, { call_id: "call_synthetic_2" });
  assert.equal(again.action_id, first.action_id);
  assert.deepEqual(again, first, "the reused row is returned unchanged");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM external_actions"), 1);
  assert.equal(notifications(db).length, 1);

  const otherSession = hold(db, MC_T0 + 6 * MIN, { session: OTHER_SESSION });
  assert.notEqual(otherSession.action_id, first.action_id);
  const otherBody = hold(db, MC_T0 + 7 * MIN, { call: emailCall({ args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "A different synthetic body." } }) });
  assert.notEqual(otherBody.action_id, first.action_id);
  assert.notEqual(otherBody.payload_sha256, first.payload_sha256);
  // A volatile key (a client request id) does not change the hash, so it is the same held call.
  const volatile = hold(db, MC_T0 + 8 * MIN, { call: emailCall({ args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text for a held send.", request_id: "req-synthetic-9" } }) });
  assert.equal(volatile.action_id, first.action_id);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM external_actions"), 3);
  assert.equal(notifications(db).length, 3);

  // After its 24 hours the hold is no longer live: the same call is held anew.
  const later = hold(db, MC_T0 + PENDING_TTL_MS + 1);
  assert.notEqual(later.action_id, first.action_id);
  // A denied hold is not reused either.
  assert.ok(denyAction(db, later.action_id, MC_T0 + PENDING_TTL_MS + 2).ok);
  const afterDeny = hold(db, MC_T0 + PENDING_TTL_MS + 3);
  assert.notEqual(afterDeny.action_id, later.action_id);
});

test("stored text is scrubbed, cleaned and clipped; the notification never repeats a secret", () => {
  const { db } = tmpDb();
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
  const call = emailCall({
    recipient_or_target: `person@example.test ${token} ${"r".repeat(1000)}`,
    subject_or_summary: `Status\u0000\u001b[31m with ${token} ${"s".repeat(500)}`,
    texts: ["", `Body with ${token}\nand a second line ${"p".repeat(1000)}`],
    operation: `send_message${"x".repeat(200)}`,
  });
  const row = openPendingAction(db, {
    session_id: SESSION, harness: "codex", mission_id: null, call_id: null, call,
    checks: [{ check: "secrets", result: "blocked" }, { check: `x\u0007${"y".repeat(100)}`, result: "pass" }, { check: "", result: "pass" }, null as never, { check: 5, result: "x" } as never],
    reason: `require_approval_external_send ${token}`,
  }, MC_T0);
  const all = JSON.stringify(row) + JSON.stringify(notifications(db));
  assert.ok(!all.includes(token), "the token is stored nowhere");
  assert.ok(row.recipient_or_target.length <= 300 && row.recipient_or_target.startsWith("person@example.test [REDACTED]"));
  assert.ok((row.subject_or_summary ?? "").length <= 200);
  assert.doesNotMatch(row.subject_or_summary ?? "", /[\x00-\x1f]/);
  assert.ok((row.preview ?? "").length <= 300 && (row.preview ?? "").startsWith("Body with [REDACTED] and a second line"));
  assert.ok(row.operation.length <= 80);
  assert.ok((row.blocked_reason ?? "").includes("[REDACTED]"));
  const checks = JSON.parse(row.checks_json as string) as CheckResult[];
  assert.equal(checks.length, 2, "empty and malformed checks are dropped");
  assert.deepEqual(checks[0], { check: "secrets", result: "blocked" });
  assert.ok(checks[1].check.length <= 60 && !/[\x00-\x1f]/.test(checks[1].check));
  assert.equal(row.mission_id, null);
  assert.equal(row.call_id, null);
});

test("a hold refuses a call it cannot identify and writes nothing", () => {
  const { db } = tmpDb();
  const call = emailCall();
  const base = { session_id: SESSION, harness: "claude-code", mission_id: null, call_id: null, call, checks: CHECKS, reason: "x" };
  assert.throws(() => openPendingAction(db, { ...base, session_id: "" }, MC_T0), TypeError);
  assert.throws(() => openPendingAction(db, { ...base, harness: "" }, MC_T0), TypeError);
  assert.throws(() => openPendingAction(db, { ...base, call: { ...call, payload_sha256: "not-a-hash" } }, MC_T0), TypeError);
  assert.throws(() => openPendingAction(db, { ...base, call: null as never }, MC_T0), TypeError);
  assert.throws(() => openPendingAction(db, base, Number.NaN), TypeError);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM external_actions"), 0);
  assert.equal(notifications(db).length, 0);
  // An unknown channel is stored as "other" rather than failing the schema check.
  const row = openPendingAction(db, { ...base, call: { ...call, channel: "carrier_pigeon" as never } }, MC_T0);
  assert.equal(row.channel, "other");
});

test("approve, then the same call is let through exactly once and records the retry's call id", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  const row = hold(db, MC_T0);
  const hc = await approval(db, row, MC_T0 + MIN);
  const r = approveActionRow(db, row.action_id, row.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0 + MIN);
  assert.ok(r.ok);
  assert.equal(r.row.status, "approved");
  assert.equal(r.row.approved_by, "human_cli");
  assert.equal(r.row.approved_via, null);
  assert.equal(r.row.approval_proof_id, hc);
  assert.equal(r.row.approval_method, "touch_id");
  assert.equal(r.row.approved_at, MC_T0 + MIN);
  assert.equal(r.row.approval_expires_at, MC_T0 + MIN + APPROVED_TTL_MS);
  assert.equal(r.row.updated_at, MC_T0 + MIN);
  const bound = db.prepare("SELECT bound_to, bound_at FROM human_confirmations WHERE confirmation_id = ?").get(hc) as { bound_to: string; bound_at: number };
  assert.deepEqual({ ...bound }, { bound_to: row.action_id, bound_at: MC_T0 + MIN }, "the confirmation is spent on this action");

  assert.equal(findApprovedForRetry(db, { session_id: SESSION, payload_sha256: row.payload_sha256 as string }, MC_T0 + 2 * MIN)?.action_id, row.action_id);
  assert.equal(takeApproval(db, verifier, SESSION, row.payload_sha256 as string, "call_synthetic_retry", MC_T0 + 2 * MIN), row.action_id);
  const used = getAction(db, row.action_id) as ActionRow;
  assert.equal(used.approval_consumed_at, MC_T0 + 2 * MIN);
  assert.equal(used.call_id, "call_synthetic_retry");
  assert.equal(used.status, "approved", "PR 4 records sent or failed once the retry's result arrives");

  // Single use: a second retry finds nothing, and holding it again makes a new row.
  assert.equal(takeApproval(db, verifier, SESSION, row.payload_sha256 as string, "call_synthetic_retry_2", MC_T0 + 3 * MIN), null);
  assert.equal(findApprovedForRetry(db, { session_id: SESSION, payload_sha256: row.payload_sha256 as string }, MC_T0 + 3 * MIN), null);
  const heldAgain = hold(db, MC_T0 + 3 * MIN);
  assert.notEqual(heldAgain.action_id, row.action_id);
  assert.equal(heldAgain.status, "pending_approval");
});

test("an approval is bound to its session, its exact payload, its window and a verifying key", async () => {
  const { db } = tmpDb();
  const { row } = await approved(db, MC_T0);
  const sha = row.payload_sha256 as string;
  const changedBody = emailCall({ args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Changed synthetic body." } });
  const changedTo = emailCall({ args: { to: "other@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text for a held send." } });
  const changedAttachments = emailCall({ args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text for a held send.", attachments: ["synthetic.pdf"] } });
  for (const c of [changedBody, changedTo, changedAttachments]) {
    assert.notEqual(c.payload_sha256, sha);
    assert.equal(takeApproval(db, fakeVerifier(), SESSION, c.payload_sha256, null, MC_T0 + MIN), null);
  }
  assert.equal(takeApproval(db, fakeVerifier(), OTHER_SESSION, sha, null, MC_T0 + MIN), null, "another session");
  assert.equal(takeApproval(db, nullProofVerifier(), SESSION, sha, null, MC_T0 + MIN), null, "no key");
  assert.equal(takeApproval(db, fakeVerifier({ deviceId: "dev_synthetic_other" }), SESSION, sha, null, MC_T0 + MIN), null, "a different key");
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, sha, null, MC_T0 + APPROVED_TTL_MS), null, "the window closed");
  assert.equal(findApprovedForRetry(db, { session_id: SESSION, payload_sha256: sha }, MC_T0 + APPROVED_TTL_MS), null);
  assert.equal(getAction(db, row.action_id)?.approval_consumed_at, null, "refused retries leave the approval unused");
  // A volatile key (a client request id) leaves the hash alone, so the approved call still goes through once.
  const volatile = emailCall({ args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text for a held send.", clientRequestId: "synthetic-2" } });
  assert.equal(volatile.payload_sha256, sha);
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, volatile.payload_sha256, null, MC_T0 + APPROVED_TTL_MS - 1), row.action_id);
});

test("verify on read: rows set to approved by hand, or pointed at another proof, let nothing through", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  // (a) status written with sqlite3 and a made-up proof id.
  const forged = hold(db, MC_T0, { call: emailCall({ args: { to: "person@example.test", body: "forged" } }) });
  db.prepare("UPDATE external_actions SET status = 'approved', approved_by = 'human_cli', approval_method = 'touch_id', approval_proof_id = 'hc_0000000000000000', approved_at = ? WHERE action_id = ?").run(MC_T0, forged.action_id);
  assert.equal(findApprovedForRetry(db, { session_id: SESSION, payload_sha256: forged.payload_sha256 as string }, MC_T0 + MIN), null);
  assert.equal(takeApproval(db, verifier, SESSION, forged.payload_sha256 as string, null, MC_T0 + MIN), null);

  // (b) a real approval for another action, copied onto this row.
  const { hc: otherProof } = await approved(db, MC_T0, { call: emailCall({ args: { to: "person@example.test", body: "the approved one" } }) });
  const swapped = hold(db, MC_T0, { call: emailCall({ args: { to: "person@example.test", body: "swapped" } }) });
  db.prepare("UPDATE external_actions SET status = 'approved', approved_by = 'human_cli', approval_method = 'touch_id', approval_proof_id = ?, approved_at = ? WHERE action_id = ?").run(otherProof, MC_T0, swapped.action_id);
  assert.equal(takeApproval(db, verifier, SESSION, swapped.payload_sha256 as string, null, MC_T0 + MIN), null);

  // (c) the person or method on the row changed after approval.
  const { row: edited } = await approved(db, MC_T0, { call: emailCall({ args: { to: "person@example.test", body: "edited" } }) });
  db.prepare("UPDATE external_actions SET approved_by = 'human_ui' WHERE action_id = ?").run(edited.action_id);
  assert.equal(takeApproval(db, verifier, SESSION, edited.payload_sha256 as string, null, MC_T0 + MIN), null);
  db.prepare("UPDATE external_actions SET approved_by = 'human_cli', approval_method = 'tty_ed25519' WHERE action_id = ?").run(edited.action_id);
  assert.equal(takeApproval(db, verifier, SESSION, edited.payload_sha256 as string, null, MC_T0 + MIN), null);
  db.prepare("UPDATE external_actions SET approval_method = 'touch_id', approved_at = ? WHERE action_id = ?").run(MC_T0 + 10 * APPROVED_TTL_MS, edited.action_id);
  assert.equal(takeApproval(db, verifier, SESSION, edited.payload_sha256 as string, null, MC_T0 + 2 * APPROVED_TTL_MS), null, "moving approved_at does not reopen the window: the signed decision time decides");

  // (d) the stored confirmation edited to claim this payload: its hash no longer matches what was signed.
  const { row: target, hc } = await approved(db, MC_T0, { call: emailCall({ args: { to: "person@example.test", body: "target" } }) });
  const otherSha = emailCall({ args: { to: "person@example.test", body: "something else" } }).payload_sha256;
  db.prepare("UPDATE external_actions SET payload_sha256 = ? WHERE action_id = ?").run(otherSha, target.action_id);
  db.prepare("UPDATE human_confirmations SET what = ? WHERE confirmation_id = ?").run(relaxWhat("action_approve", { action_id: target.action_id, payload_sha256: otherSha }), hc);
  assert.equal(takeApproval(db, verifier, SESSION, otherSha, null, MC_T0 + MIN), null);

  // None of these consumed anything; the genuine approval still works once.
  const { row: genuine } = await approved(db, MC_T0, { call: emailCall({ args: { to: "person@example.test", body: "genuine" } }) });
  assert.equal(takeApproval(db, verifier, SESSION, genuine.payload_sha256 as string, null, MC_T0 + MIN), genuine.action_id);
});

test("approveActionRow refuses anything but a matching, fresh, unspent person approval of a live hold", async () => {
  const { db } = tmpDb();
  const row = hold(db, MC_T0);
  const sha = row.payload_sha256 as string;
  const hc = await approval(db, row, MC_T0);
  const by = { confirmation_id: hc, actor: "human_cli" as const, via: null };
  const refuse = (r: ReturnType<typeof approveActionRow>, status: number, re: RegExp) => {
    assert.ok(!r.ok);
    assert.equal(r.status, status);
    assert.match(r.error, re);
  };
  refuse(approveActionRow(db, "ea_000000000000", sha, by, MC_T0), 404, /No held send/);
  refuse(approveActionRow(db, "not-an-id", sha, by, MC_T0), 404, /No held send/);
  refuse(approveActionRow(db, row.action_id, "b".repeat(64), by, MC_T0), 409, /different content/);
  refuse(approveActionRow(db, row.action_id, sha, { ...by, actor: "human_ui" }, MC_T0), 409, /does not match/);
  refuse(approveActionRow(db, row.action_id, sha, { ...by, via: "slack" }, MC_T0), 409, /remote approval/);
  refuse(approveActionRow(db, row.action_id, sha, { ...by, actor: "agent_mcp" as never }, MC_T0), 409, /Only a person/);
  // A confirmation of another kind, or for another action, does not approve this one.
  const passReq: RelaxRequest = { kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: MISSION, until: MC_T0 + 3_600_000 }), statement: "Let agents work on relay-refactor without asking for 1 hour?" };
  const passProof = await fakeApprovalPort({ now: () => MC_T0 }).confirm(passReq);
  assert.ok(!("refused" in passProof));
  const passHc = recordConfirmation(db, passReq, passProof, "human_cli", null, fakeVerifier(), MC_T0);
  refuse(approveActionRow(db, row.action_id, sha, { ...by, confirmation_id: passHc }, MC_T0), 409, /does not match/);
  const other = hold(db, MC_T0, { call: emailCall({ args: { body: "another synthetic send" } }) });
  const otherHc = await approval(db, other, MC_T0);
  refuse(approveActionRow(db, row.action_id, sha, { ...by, confirmation_id: otherHc }, MC_T0), 409, /does not match/);
  refuse(approveActionRow(db, row.action_id, sha, { ...by, confirmation_id: "hc_ffffffffffffffff" }, MC_T0), 409, /does not match/);
  // A confirmation already spent on something else.
  assert.ok(bindConfirmation(db, hc, "something:else", MC_T0));
  refuse(approveActionRow(db, row.action_id, sha, by, MC_T0), 409, /already used/);
  assert.equal(getAction(db, row.action_id)?.status, "pending_approval", "every refusal left the hold as it was");

  // A confirmation too old to use.
  const stale = hold(db, MC_T0, { call: emailCall({ args: { body: "stale synthetic send" } }) });
  const staleHc = await approval(db, stale, MC_T0);
  refuse(approveActionRow(db, stale.action_id, stale.payload_sha256 as string, { ...by, confirmation_id: staleHc }, MC_T0 + APPROVED_TTL_MS), 409, /too old/);
  // A hold whose 24 hours ran out.
  const expired = hold(db, MC_T0, { call: emailCall({ args: { body: "expired synthetic send" } }) });
  const late = MC_T0 + PENDING_TTL_MS;
  const lateHc = await approval(db, expired, late);
  refuse(approveActionRow(db, expired.action_id, expired.payload_sha256 as string, { ...by, confirmation_id: lateHc }, late), 409, /expired/);
  // Already approved, or denied.
  const twice = hold(db, MC_T0, { call: emailCall({ args: { body: "approved twice" } }) });
  const hc1 = await approval(db, twice, MC_T0);
  assert.ok(approveActionRow(db, twice.action_id, twice.payload_sha256 as string, { ...by, confirmation_id: hc1 }, MC_T0).ok);
  const hc2 = await approval(db, twice, MC_T0 + 1);
  refuse(approveActionRow(db, twice.action_id, twice.payload_sha256 as string, { ...by, confirmation_id: hc2 }, MC_T0 + 1), 409, /no longer waiting.*approved/);
  const denied = hold(db, MC_T0, { call: emailCall({ args: { body: "denied synthetic send" } }) });
  assert.ok(denyAction(db, denied.action_id, MC_T0).ok);
  const deniedHc = await approval(db, denied, MC_T0);
  refuse(approveActionRow(db, denied.action_id, denied.payload_sha256 as string, { ...by, confirmation_id: deniedHc }, MC_T0), 409, /no longer waiting.*denied/);
});

test("a confirmation the relax path already bound to this action approves it; a remote approval records its channel", async () => {
  const { db } = tmpDb();
  const row = hold(db, MC_T0);
  const hc = await approval(db, row, MC_T0);
  assert.ok(bindConfirmation(db, hc, row.action_id, MC_T0), "applyRelaxAction binds before it routes");
  assert.ok(approveActionRow(db, row.action_id, row.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0).ok);

  const phone = hold(db, MC_T0, { call: emailCall({ args: { body: "approved from a phone" } }) });
  const remoteHc = await approval(db, phone, MC_T0, { actor: "human_remote", via: "slack" });
  const r = approveActionRow(db, phone.action_id, phone.payload_sha256 as string, { confirmation_id: remoteHc, actor: "human_remote", via: "slack" }, MC_T0);
  assert.ok(r.ok);
  assert.equal(r.row.approved_by, "human_remote");
  assert.equal(r.row.approved_via, "slack");
  assert.equal(r.row.approval_method, "remote_token");
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, phone.payload_sha256 as string, null, MC_T0 + MIN), phone.action_id);
});

test("consumeApproval is single use and only within the approval window", async () => {
  const { db } = tmpDb();
  const pending = hold(db, MC_T0, { call: emailCall({ args: { body: "still pending" } }) });
  assert.equal(consumeApproval(db, pending.action_id, null, MC_T0), false);
  assert.equal(consumeApproval(db, "ea_000000000000", null, MC_T0), false);
  assert.equal(consumeApproval(db, "nope", null, MC_T0), false);
  const { row } = await approved(db, MC_T0);
  assert.equal(consumeApproval(db, row.action_id, null, MC_T0 + APPROVED_TTL_MS), false, "too late");
  assert.equal(consumeApproval(db, row.action_id, null, MC_T0 + MIN), true);
  assert.equal(getAction(db, row.action_id)?.call_id, "call_synthetic_1", "no new call id keeps the old one");
  assert.equal(consumeApproval(db, row.action_id, "call_x", MC_T0 + MIN), false, "single use");
});

test("denyAction: a pending hold becomes denied; anything else is a 404 or a 409", async () => {
  const { db } = tmpDb();
  assert.deepEqual(denyAction(db, "ea_000000000000", MC_T0), { ok: false, status: 404, error: "No held send with that id." });
  const row = hold(db, MC_T0);
  const r = denyAction(db, row.action_id, MC_T0 + MIN);
  assert.ok(r.ok);
  assert.equal(r.row.status, "denied");
  assert.equal(r.row.updated_at, MC_T0 + MIN);
  const again = denyAction(db, row.action_id, MC_T0 + 2 * MIN);
  assert.ok(!again.ok && again.status === 409);
  const { row: ok } = await approved(db, MC_T0, { call: emailCall({ args: { body: "approved, then denied" } }) });
  const late = denyAction(db, ok.action_id, MC_T0 + MIN);
  assert.ok(!late.ok && late.status === 409 && /approved/.test(late.error));
  // A hold past its 24 hours that nothing has marked expired yet can still be denied (tightening).
  const old = hold(db, MC_T0, { call: emailCall({ args: { body: "old hold" } }) });
  assert.ok(denyAction(db, old.action_id, MC_T0 + 2 * PENDING_TTL_MS).ok);
  assert.throws(() => denyAction(db, row.action_id, Number.NaN), TypeError);
});

test("the answer to a held push is the answer to its earlier attempts; a push elsewhere, another session's and a message stay", async () => {
  const { db } = tmpDb();
  const push = (commit: string, branch = "main") => emailCall({
    class: "public_push", channel: "github_push", operation: "git_push", source: "git", tool: "git", recipient_or_target: `origin ${branch}`, subject_or_summary: `push to origin ${branch}`,
    texts: [], args: { argv: ["git", "push", "origin", branch], commit }, seal: { refusal: null, target: `https://git.example.test/acme/relay.git, commit ${commit}`, screen: `Commit: ${commit}`, files: [] },
  });
  const status = (r: ActionRow) => getAction(db, r.action_id)?.status;
  const open = (r: ActionRow) => count(db, "SELECT COUNT(*) AS n FROM notifications WHERE action_id = ? AND acked_at IS NULL", r.action_id);
  const [first, second] = [hold(db, MC_T0, { call: push("1a2b3c4") }), hold(db, MC_T0 + MIN, { call: push("5d6e7f8") })];
  const [elsewhere, theirs, mail] = [hold(db, MC_T0, { call: push("1a2b3c4", "docs") }), hold(db, MC_T0, { session: OTHER_SESSION, call: push("1a2b3c4") }), hold(db, MC_T0)];
  const last = hold(db, MC_T0 + 3 * MIN, { call: push("9f8e7d6") });
  // The second attempt is denied: the first goes with it, the later one still waits for its own answer.
  assert.ok(denyAction(db, second.action_id, MC_T0 + 4 * MIN).ok);
  assert.deepEqual([first, second, last, elsewhere, theirs, mail].map(status), ["denied", "denied", "pending_approval", "pending_approval", "pending_approval", "pending_approval"]);
  assert.deepEqual([first, second, last].map(open), [0, 0, 1], "their notices go with them");
  const newest = hold(db, MC_T0 + 5 * MIN, { call: push("0a1b2c3") });
  const hc = await approval(db, newest, MC_T0 + 6 * MIN);
  assert.ok(approveActionRow(db, newest.action_id, newest.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0 + 6 * MIN).ok);
  assert.deepEqual([last, newest, elsewhere, theirs, mail].map(status), ["expired", "approved", "pending_approval", "pending_approval", "pending_approval"]);
});

test("setApprovalToken stores only a token hash and its expiry, on a pending hold, without shortening the hold", async () => {
  const { db } = tmpDb();
  const row = hold(db, MC_T0);
  const tokenHash = "c".repeat(64);
  setApprovalToken(db, row.action_id, tokenHash, MC_T0 + 5 * MIN);
  const after = getAction(db, row.action_id) as ActionRow;
  assert.equal(after.approval_token_hash, tokenHash);
  assert.equal(after.approval_expires_at, MC_T0 + 5 * MIN);
  // The token expiring does not end the hold: the same call ten minutes later is still the same held row.
  assert.equal(hold(db, MC_T0 + 10 * MIN, { call_id: "call_synthetic_3" }).action_id, row.action_id);
  assert.throws(() => setApprovalToken(db, row.action_id, "raw-token-value", MC_T0), TypeError);
  assert.throws(() => setApprovalToken(db, row.action_id, "C".repeat(64), MC_T0), TypeError);
  assert.throws(() => setApprovalToken(db, row.action_id, tokenHash, Number.NaN), TypeError);
  assert.throws(() => setApprovalToken(db, "ea_000000000000", tokenHash, MC_T0), /No held send/);
  const { row: done } = await approved(db, MC_T0, { call: emailCall({ args: { body: "already approved" } }) });
  assert.throws(() => setApprovalToken(db, done.action_id, tokenHash, MC_T0), /no longer waiting/);
});

test("getAction returns null for unknown or malformed ids", () => {
  const { db } = tmpDb();
  assert.equal(getAction(db, "ea_000000000000"), null);
  assert.equal(getAction(db, "ea_xyz"), null);
  assert.equal(getAction(db, "' OR 1=1 --"), null);
  assert.equal(getAction(db, undefined as never), null);
});

/** A held command on this computer, shaped like boundaries.ts commandCall. */
function commandHold(operation: "destructive_command" | "git_commit", summary: string): OutboundCall {
  return emailCall({
    class: "draft", channel: "other", operation, source: "shell", server: null, tool: "shell",
    recipient_or_target: operation === "git_commit" ? "this repository" : "this computer",
    subject_or_summary: summary, texts: [], args: { command: summary, cwd: "/synthetic/repo" },
  });
}

test("a held command is worded as a command, not a send", () => {
  const { db } = tmpDb();
  const row = hold(db, MC_T0, { call: commandHold("destructive_command", "rm -rf /synthetic/build") });
  const commit = hold(db, MC_T0, { call: commandHold("git_commit", "git commit -m 'Synthetic change'") });
  const notes = notifications(db);
  assert.equal(notes.length, 2);
  for (const n of notes) {
    assert.equal(n.title, "Align is holding a command for your approval");
    assert.match(n.body, /Nothing was run\./);
    assert.doesNotMatch(`${n.title} ${n.body}`, /\bsend\b|Nothing was sent|Outside service/);
  }
  const byId = new Map(notes.map((n) => [n.action_id, n]));
  assert.match(byId.get(row.action_id)!.body, /^Command on this computer: rm -rf \/synthetic\/build\./);
  assert.match(byId.get(commit.action_id)!.body, /^Git commit in this repository: git commit -m 'Synthetic change'\./);
  db.close();
});

test("on Windows the hold notification says it cannot be approved there yet and names only deny-action, a command that exists", () => {
  const { db } = tmpDb();
  const row = hold(db, MC_T0, { platform: "win32" });
  const [n] = notifications(db);
  assert.match(n.body, /Align cannot take your approval on Windows yet/);
  // No phone approval is promised (D21: the phone remote runs in align-d, which does not run on Windows yet, and
  // align remote slack setup is refused there), and no terminal approval (no key there).
  assert.doesNotMatch(n.body, /align remote|phone|Slack/i);
  assert.doesNotMatch(n.body, /align approve-action/);
  assert.match(n.body, new RegExp(`align deny-action ${row.action_id}`));
  db.close();
});

test("held text is stripped of color codes, controls and bidi marks before it is scrubbed", () => {
  const { db } = tmpDb();
  const token = ["ghp", "_", "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8"].join("");
  const call = emailCall({
    recipient_or_target: "person@example.test\u202e",
    subject_or_summary: `Status \x1b[32m${token}\x1b[0m`,
    texts: [`Body ${token.slice(0, 8)}\x1b[0m${token.slice(8)} and \u202eflip\u200b`],
  });
  const row = hold(db, MC_T0, { call });
  const stored = getAction(db, row.action_id)!;
  for (const text of [stored.recipient_or_target, stored.subject_or_summary ?? "", stored.preview ?? ""]) {
    assert.ok(!text.includes(token), JSON.stringify(text));
    assert.ok(!/[\x00-\x1f\x7f-\x9f\u202e\u200b]/.test(text), JSON.stringify(text));
  }
  assert.ok((stored.subject_or_summary ?? "").includes("[REDACTED]"));
  assert.ok((stored.preview ?? "").includes("[REDACTED]"));
  const [n] = notifications(db);
  assert.ok(!`${n.title} ${n.body}`.includes(token));
  db.close();
});

test("the longest recipient and subject never push the approve and deny commands out of the notification body", () => {
  const { db } = tmpDb();
  const call = emailCall({ recipient_or_target: `${"r".repeat(400)}@example.test`, subject_or_summary: `Synthetic ${"s".repeat(400)}` });
  const row = hold(db, MC_T0, { call });
  const win = hold(db, MC_T0, { call: emailCall({ recipient_or_target: `${"w".repeat(400)}@example.test`, subject_or_summary: "x".repeat(400) }), platform: "win32" });
  const byId = new Map(notifications(db).map((n) => [n.action_id, n]));
  const mac = byId.get(row.action_id)!;
  assert.ok(mac.body.length <= 600, String(mac.body.length));
  assert.match(mac.body, new RegExp(`align approve-action ${row.action_id}, or deny it with align deny-action ${row.action_id}\\.$`));
  assert.match(mac.body, /Nothing was sent\./);
  const phone = byId.get(win.action_id)!;
  assert.ok(phone.body.length <= 600, String(phone.body.length));
  assert.match(phone.body, new RegExp(`align deny-action ${win.action_id}\\.$`));
  db.close();
});

test("the preview shows the body, not the subject that mail and gh list first", () => {
  const { db } = tmpDb();
  const call = emailCall({ texts: ["Weekly status (synthetic)", "The synthetic body a person should read before approving."] });
  const row = hold(db, MC_T0, { call });
  assert.equal(row.preview, "The synthetic body a person should read before approving.");
  // With only the subject to show, the subject is the preview.
  const { db: db2 } = tmpDb();
  assert.equal(hold(db2, MC_T0, { call: emailCall({ texts: ["Weekly status (synthetic)"] }) }).preview, "Weekly status (synthetic)");
});

test("recordBlocked: a refused call is one blocked row with a label only, no content and no notification", () => {
  const { db } = tmpDb();
  const key = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  const call = emailCall({ recipient_or_target: `person@example.test ${key}`, subject_or_summary: "Synthetic Corp numbers", texts: [`body with ${key}`] });
  const block = (label: string, now: number, o: { session?: string; c?: OutboundCall } = {}) =>
    recordBlocked(db, { session_id: o.session ?? SESSION, harness: "claude-code", mission_id: MISSION, call_id: "call_synthetic_blocked", call: o.c ?? call, reason_label: label }, now);
  const row = block("secret", MC_T0);
  assert.match(row.action_id, /^ea_[0-9a-f]{12}$/);
  assert.deepEqual(
    [row.status, row.blocked_reason, row.channel, row.operation, row.subject_or_summary, row.preview, row.checks_json, row.payload_sha256, row.mission_id, row.call_id],
    ["blocked", "secret", "email", "send_message", null, null, null, call.payload_sha256, MISSION, "call_synthetic_blocked"],
  );
  assert.ok(!row.recipient_or_target.includes(key), "the recipient is scrubbed");
  assert.equal([row.approval_proof_id, row.approved_by, row.approved_at, row.approval_expires_at].every((v) => v === null), true);
  // The agent retrying the same refused call adds nothing; another reason, session or a later time adds a row.
  assert.equal(block("secret", MC_T0 + MIN).action_id, row.action_id);
  assert.notEqual(block("em_dash", MC_T0 + MIN).action_id, row.action_id);
  assert.notEqual(block("secret", MC_T0 + MIN, { session: OTHER_SESSION }).action_id, row.action_id);
  assert.notEqual(block("secret", MC_T0 + 11 * MIN).action_id, row.action_id);
  // A reason that is not a label (a matched term, free text) is stored as "blocked".
  assert.equal(block("Synthetic Corp", MC_T0 + 20 * MIN).blocked_reason, "blocked");
  assert.equal(block("destructive:rm_recursive_force", MC_T0 + 20 * MIN).blocked_reason, "destructive:rm_recursive_force");
  // Nothing is waiting for the person: no notification, and a blocked row can be neither taken nor denied.
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n), 0);
  assert.equal(findApprovedForRetry(db, { session_id: SESSION, payload_sha256: call.payload_sha256 }, MC_T0 + MIN), null);
  const denied = denyAction(db, row.action_id, MC_T0 + MIN);
  assert.equal(denied.ok, false);
  // A call it cannot identify is refused and nothing is written.
  const before = Number((db.prepare("SELECT COUNT(*) AS n FROM external_actions").get() as { n: number }).n);
  assert.throws(() => block("secret", MC_T0, { c: { ...call, payload_sha256: "not-a-hash" } }), TypeError);
  assert.throws(() => recordBlocked(db, { session_id: "", harness: "claude-code", mission_id: null, call_id: null, call, reason_label: "secret" }, MC_T0), TypeError);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM external_actions").get() as { n: number }).n), before);
});
