// The ledger part of the External Action Ledger (engine/actions.ts, PR 4 part of B11): a tool result of an outbound
// call becomes one sent, drafted, failed or unconfirmed row with the receipt found in its output; re-reading the same
// call updates that row; a retry after the person's approval settles the approved row; the CLI records its own sends;
// listActions filters; expireActions (through pruneMissionControl) ends stale holds and approvals and deletes rows
// after 180 days. Every session, mission, repository, remote, recipient, receipt and payload in this file is
// SYNTHETIC (example.test hosts, example/widgets repositories, ses_synthetic_* sessions); tokens are assembled at run
// time from a seeded generator, and proofs come from the shared fake approval port and fake verifier.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTIONS_RETENTION_MS, CLI_ACTOR, LIST_ACTIONS_MAX, RECEIPT_FALLBACK_CHARS, RECEIPT_SCAN_CHARS, RETRY_MATCH_MS,
  approveActionRow, denyAction, expireActions, getAction, listActions, listActionsQuery, openPendingAction, receiptFrom, recordActionResult, recordBlocked,
  recordExternalAction, safeReceipt, setApprovalToken, takeApproval, type ActionRow, type ActionStatus,
} from "../../src/supervision/engine/actions.ts";
import { pruneMissionControl, sweep } from "../../src/supervision/engine/compactor.ts";
import { recordConfirmation, relaxWhat, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { APPROVED_TTL_MS, PENDING_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { classifyOutbound, payloadSha256, shellOutbound, type OutboundCall } from "../../src/supervision/engine/outbound.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { handleHook, parseHookInput, type HookInput } from "../../src/supervision/hooks/handler.ts";
import { ingestEvent, type ExecEventInput } from "../../src/supervision/engine/ingest.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, fakeWorktreeRepo, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";
import fs from "node:fs";
import path from "node:path";
import { mixed, seeded } from "./v3-corpus/planted.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SESSION = "ses_synthetic_ledger_1";
const MISSION = "ms_0000bbbb0000bbbb";
const ESC = "\u001b";

/** A GitHub-token-shaped string assembled at run time (nothing credential-shaped is stored in this file). */
function plantedToken(seed: number): string {
  return ["gh", "p_", mixed(seeded(seed), 36)].join("");
}

/**
 * A synthetic outbound call, hashed the way outbound.ts hashes it. A different subject is a different message: it goes
 * into the arguments too, so the payload hash differs.
 */
function call(over: Partial<Record<keyof OutboundCall, unknown>> = {}): OutboundCall {
  const subject = typeof over.subject_or_summary === "string" ? over.subject_or_summary : "Weekly status (synthetic)";
  const merged = {
    class: "send",
    channel: "email",
    operation: "send_message",
    source: "mcp",
    server: "synthetic_gmail",
    tool: "send_message",
    recipient_or_target: "person@example.test",
    subject_or_summary: "Weekly status (synthetic)",
    texts: ["Synthetic body text."],
    args: { to: "person@example.test", subject, body: "Synthetic body text." },
    confidence: "high",
    force: false,
    remote: null,
    branch: null,
    ...over,
  } as unknown as OutboundCall;
  return { ...merged, payload_sha256: typeof over.payload_sha256 === "string" ? over.payload_sha256 : payloadSha256(merged) };
}

/** The only push of `git push origin <branch>` from a synthetic checkout, as the shell reader classifies it. */
function pushCall(branch = "main"): OutboundCall {
  const calls = shellOutbound(`git push origin ${branch}`, "/synthetic/relay-refactor", null);
  assert.equal(calls.length, 1);
  return calls[0];
}

function result(db: Db, o: { call?: OutboundCall; status?: "ok" | "error" | "unconfirmed"; output?: string | null; call_id?: string | null; ts?: number; session?: string; mission?: string | null }): ActionRow | null {
  return recordActionResult(db, {
    session_id: o.session ?? SESSION,
    harness: "claude-code",
    mission_id: o.mission === undefined ? MISSION : o.mission,
    call_id: o.call_id === undefined ? "call_synthetic_1" : o.call_id,
    call: o.call ?? call(),
    status: o.status ?? "ok",
    output: o.output === undefined ? null : o.output,
    ts: o.ts ?? MC_T0,
  });
}

const rows = (db: Db): ActionRow[] => listActions(db, { since: 0, limit: LIST_ACTIONS_MAX });
const count = (db: Db): number => Number((db.prepare("SELECT COUNT(*) AS n FROM external_actions").get() as { n: number }).n);

/** Hold the call, record the person's approval and approve the row (the state after `align approve-action`). */
async function approvedHold(db: Db, c: OutboundCall, now: number, held_call_id: string | null = "call_held_1"): Promise<ActionRow> {
  const row = openPendingAction(db, {
    session_id: SESSION, harness: "claude-code", mission_id: MISSION, call_id: held_call_id, call: c, checks: [{ check: "secrets", result: "pass" }],
    reason: "require_approval_external_send",
  }, now, "darwin");
  const req: RelaxRequest = {
    kind: "action_approve",
    what: relaxWhat("action_approve", { action_id: row.action_id, payload_sha256: row.payload_sha256 as string }),
    statement: "Send the held message? Approve only what you started.",
  };
  const proof = await fakeApprovalPort({ method: "touch_id", now: () => now }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), now);
  const r = approveActionRow(db, row.action_id, row.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, now);
  assert.ok(r.ok, JSON.stringify(r));
  return r.row;
}

// ---- Stored text ----------------------------------------------------------------------------------------------------

test("a result row is scrubbed and clipped like a hold: a token in the subject is removed, summary 200, recipient 300, preview 300", () => {
  const { db } = tmpDb();
  const secret = plantedToken(0x5eed_a001);
  const c = call({
    subject_or_summary: `Deploy key ${secret} ${ESC}[31mred${ESC}[0m ${"x".repeat(400)}`,
    recipient_or_target: `${"r".repeat(350)}@example.test`,
    texts: [`Body with ${secret} inside ${"y".repeat(500)}`],
  });
  const row = result(db, { call: c });
  assert.ok(row);
  assert.equal(row.status, "sent");
  for (const v of [row.subject_or_summary, row.recipient_or_target, row.preview]) {
    assert.ok(v);
    assert.equal(v.includes(secret), false, "no token is stored");
    assert.equal(v.includes(secret.slice(4)), false, "not even the token's tail");
    assert.equal(v.includes(ESC), false, "no terminal escapes");
  }
  assert.match(row.subject_or_summary as string, /\[REDACTED\]/);
  assert.ok((row.subject_or_summary as string).length <= 200);
  assert.ok(row.subject_or_summary?.endsWith("..."));
  assert.ok(row.recipient_or_target.length <= 300);
  assert.ok((row.preview as string).length <= 300);
  assert.equal(row.checks_json, null, "an unheld call has no checks");
  assert.equal(row.blocked_reason, null);
  assert.equal(row.payload_sha256, c.payload_sha256);
  assert.deepEqual([row.session_id, row.harness, row.mission_id, row.call_id, row.ts, row.updated_at], [SESSION, "claude-code", MISSION, "call_synthetic_1", MC_T0, MC_T0]);
});

test("null and no row for input that is not an outbound call result", () => {
  const { db } = tmpDb();
  const good = call();
  const base = { session_id: SESSION, harness: "claude-code", mission_id: null, call_id: "c1", call: good, status: "ok" as const, output: null, ts: MC_T0 };
  const bad: unknown[] = [
    null,
    { ...base, call: null },
    { ...base, call: { ...good, payload_sha256: "not-a-sha" } },
    { ...base, call: { ...good, class: "read" } },
    { ...base, session_id: "" },
    { ...base, harness: "" },
    { ...base, status: "denied" },
    { ...base, ts: Number.NaN },
  ];
  for (const b of bad) assert.equal(recordActionResult(db, b as Parameters<typeof recordActionResult>[1]), null, JSON.stringify(b));
  assert.equal(count(db), 0);
});

// ---- Status mapping and dedupe ----------------------------------------------------------------------------------------

test("status: ok is sent, a draft's ok is drafted, error is failed with no receipt, unconfirmed is sent only with a receipt", () => {
  const { db } = tmpDb();
  const prOut = "Creating pull request for feat into main in example/widgets\n\nhttps://github.com/example/widgets/pull/42\n";
  const cases: { status: "ok" | "error" | "unconfirmed"; c: OutboundCall; output: string | null; want: ActionStatus; receipt: string | null }[] = [
    { status: "ok", c: call(), output: null, want: "sent", receipt: null },
    { status: "ok", c: call({ class: "draft", operation: "create_draft", tool: "create_draft" }), output: null, want: "drafted", receipt: null },
    { status: "error", c: call({ channel: "github_pr", operation: "pr_create", subject_or_summary: "A" }), output: prOut, want: "failed", receipt: null },
    { status: "unconfirmed", c: call({ subject_or_summary: "B" }), output: "no receipt here", want: "unconfirmed", receipt: null },
    { status: "unconfirmed", c: call({ channel: "github_pr", operation: "pr_create", subject_or_summary: "C" }), output: prOut, want: "sent", receipt: "https://github.com/example/widgets/pull/42" },
    { status: "unconfirmed", c: call({ class: "draft", operation: "create_draft", subject_or_summary: "D" }), output: '{"id":"r-synthetic01","message":{"id":"18c2f0a1b2c3d4e5","threadId":"18c2f0a1b2c3d4e5"}}', want: "drafted", receipt: "gmail:18c2f0a1b2c3d4e5" },
  ];
  cases.forEach((k, i) => {
    const row = result(db, { call: k.c, status: k.status, output: k.output, call_id: `call_status_${i}` });
    assert.ok(row);
    assert.equal(row.status, k.want, `${k.status} ${k.c.class}`);
    assert.equal(row.receipt_url, k.receipt, `${k.status} ${k.c.class}`);
  });
  assert.equal(count(db), cases.length);
});

test("dedupe: the hook and then the transcript reader report one call: one row, updated; a second call is a second row", () => {
  const { db } = tmpDb();
  const c = pushCall();
  const out = "To https://github.com/example/widgets.git\n   1a2b3c4..5d6e7f8  main -> main\n";
  const first = result(db, { call: c, status: "unconfirmed", output: "", call_id: "toolu_synthetic_1", ts: MC_T0 });
  assert.equal(first?.status, "unconfirmed");
  const second = result(db, { call: c, status: "ok", output: out, call_id: "toolu_synthetic_1", ts: MC_T0 + 2_000 });
  assert.equal(second?.action_id, first?.action_id);
  assert.equal(second?.status, "sent");
  assert.equal(second?.receipt_url, "git:https://github.com/example/widgets.git main@5d6e7f8");
  assert.equal(second?.updated_at, MC_T0 + 2_000);
  // A third, unconfirmed reading (no output) neither downgrades the settled status nor drops the receipt.
  const third = result(db, { call: c, status: "unconfirmed", output: null, call_id: "toolu_synthetic_1", ts: MC_T0 + 1_000 });
  assert.equal(third?.action_id, first?.action_id);
  assert.equal(third?.status, "sent");
  assert.equal(third?.receipt_url, "git:https://github.com/example/widgets.git main@5d6e7f8");
  assert.equal(third?.updated_at, MC_T0 + 2_000, "an older reading never moves updated_at back");
  assert.equal(count(db), 1);
  // The same call read with different arguments (the transcript holds less than the hook) still finds its row by target.
  const loose = { ...c, payload_sha256: "f".repeat(64) } as OutboundCall;
  assert.equal(result(db, { call: loose, call_id: "toolu_synthetic_1", output: out })?.action_id, first?.action_id);
  assert.equal(count(db), 1);
  // The same push again is another call with its own row.
  const again = result(db, { call: c, call_id: "toolu_synthetic_2", output: out, ts: MC_T0 + 60_000 });
  assert.notEqual(again?.action_id, first?.action_id);
  assert.equal(count(db), 2);
});

test("ingest (B4.4): the hook's row and the transcript row of one call id give one ledger row; started, denied and plain rows give none", () => {
  const { db } = tmpDb();
  const repo = "/synthetic/relay-refactor";
  const push: ExecEventInput = {
    session_id: SESSION, harness: "claude-code", repo_root: repo, git_branch: "main", cwd: repo, call_id: "toolu_synthetic_push_1",
    kind: "git", tool_name: "Bash", target: "git push origin main", args: { command: "git push origin main" }, status: "started",
  };
  const out = "To https://github.com/example/widgets.git\n   1a2b3c4..5d6e7f8  main -> main\n";
  ingestEvent(db, { ...push, ts: MC_T0 }, MC_T0);
  assert.equal(count(db), 0, "a started call has not run yet");
  // The hook's PostToolUse row, then the transcript reader's row of the same call (no output, unconfirmed).
  ingestEvent(db, { ...push, status: "ok", output: out, ts: MC_T0 + 2_000 }, MC_T0 + 2_000);
  ingestEvent(db, { ...push, status: "unconfirmed", output: null, ts: MC_T0 + 2_000 }, MC_T0 + 60_000);
  assert.equal(count(db), 1);
  const [row] = rows(db);
  const session = db.prepare("SELECT mission_id FROM sessions WHERE session_id = ?").get(SESSION) as { mission_id: string | null };
  assert.equal(row.status, "sent");
  assert.equal(row.receipt_url, "git:https://github.com/example/widgets.git main@5d6e7f8");
  assert.equal(row.call_id, "toolu_synthetic_push_1");
  assert.equal(row.mission_id, session.mission_id, "filed under the session's mission");
  assert.equal(row.payload_sha256, pushCall().payload_sha256, "the payload hash the hook would hold and approve under");
  // A denied push never ran; a plain command and a read-only MCP call are not outbound.
  ingestEvent(db, { ...push, call_id: "toolu_synthetic_push_2", status: "denied", ts: MC_T0 + 3 * MIN }, MC_T0 + 3 * MIN);
  ingestEvent(db, { ...push, call_id: "toolu_synthetic_ls", kind: "shell", target: "ls -la", args: { command: "ls -la" }, status: "ok", ts: MC_T0 + 4 * MIN }, MC_T0 + 4 * MIN);
  ingestEvent(db, { session_id: SESSION, harness: "claude-code", repo_root: repo, git_branch: "main", cwd: repo, call_id: "toolu_synthetic_read", kind: "mcp", tool_name: "mcp__gmail__get_thread", target: "gmail/get_thread", args: { id: "t-synthetic" }, status: "ok", ts: MC_T0 + 5 * MIN }, MC_T0 + 5 * MIN);
  assert.equal(count(db), 1);
  // An MCP send through ingest is a second row, settled by its own result.
  const mail = { to: ["person@example.test"], subject: "Weekly status (synthetic)", body: "Synthetic body text." };
  ingestEvent(db, { session_id: SESSION, harness: "claude-code", repo_root: repo, git_branch: "main", cwd: repo, call_id: "toolu_synthetic_mail", kind: "mcp", tool_name: "mcp__gmail__send_message", target: "gmail/send_message", args: mail, status: "error", ts: MC_T0 + 6 * MIN }, MC_T0 + 6 * MIN);
  assert.equal(count(db), 2);
  assert.equal(rows(db).find((r) => r.call_id === "toolu_synthetic_mail")?.status, "failed");
  // The exec_events rows are all there: the ledger never undoes or replaces an event.
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE session_id = ?").get(SESSION) as { n: number }).n) >= 5, true);
});

// ---- Through handleHook: the hook's own PreToolUse and PostToolUse, not ingestEvent with hand-made args ---------------

const HOOK_REPO = "/synthetic/relay-refactor";
const HELD_TEXT = /^Align held this send for your approval \(`(ea_[0-9a-f]{12})`\)\./;
const MAIL_ARGS = { to: ["person@example.test"], subject: "Weekly status (synthetic)", body: "Synthetic body text." };
const MAIL_REPLY = { id: "18c2f0a1b2c3d4e5", threadId: "18c2f0a1b2c3d4e5" };

/** A Claude Code Gmail MCP send as the hook client posts it: PreToolUse, or PostToolUse with the tool's reply. */
function mailHook(event: "PreToolUse" | "PostToolUse", call_id: string): HookInput {
  return parseHookInput("claude", event, {
    session_id: SESSION, cwd: HOOK_REPO, tool_name: "mcp__gmail__send_message", tool_input: MAIL_ARGS, tool_use_id: call_id,
    ...(event === "PostToolUse" ? { tool_response: JSON.stringify(MAIL_REPLY) } : {}),
  }, new Map())!;
}

/** align-d's call for a hook (privateSocket observe mode; the gate and the mission guard on). */
const viaHook = (db: Db, home: string, input: HookInput, now: number) => handleHook(db, home, input, now, true, null, false, true, true);

test("handleHook: a hooked MCP send gets one sent row with its recipient, subject and the hold's payload hash, and a transcript reading adds none", () => {
  const { db, home } = tmpDb();
  assert.equal(viaHook(db, home, mailHook("PreToolUse", "toolu_synthetic_mail_1"), MC_T0).exit_code, 0);
  assert.equal(viaHook(db, home, mailHook("PostToolUse", "toolu_synthetic_mail_1"), MC_T0 + 1_000).exit_code, 0);
  const expected = classifyOutbound({ harness: "claude-code", flavor: "claude", tool_name: "mcp__gmail__send_message", tool_input: MAIL_ARGS, cwd: HOOK_REPO, items: [] }, null);
  assert.equal(expected.length, 1);
  assert.equal(count(db), 1);
  const [row] = rows(db);
  assert.equal(row.status, "sent");
  assert.equal(row.recipient_or_target, "person@example.test");
  assert.equal(row.subject_or_summary, "Weekly status (synthetic)");
  assert.equal(row.payload_sha256, expected[0].payload_sha256, "the hash PreToolUse would hold and approve under");
  assert.equal(row.receipt_url, "gmail:18c2f0a1b2c3d4e5");
  // The transcript reader's row of the same call (OTLP plus hooks) settles the same row.
  ingestEvent(db, {
    session_id: SESSION, harness: "claude-code", cwd: HOOK_REPO, call_id: "toolu_synthetic_mail_1", kind: "mcp", tool_name: "mcp__gmail__send_message",
    target: "gmail/send_message", args: MAIL_ARGS, status: "unconfirmed", ts: MC_T0 + 1_000,
  }, MC_T0 + MIN);
  assert.equal(count(db), 1);
  assert.equal(rows(db)[0].status, "sent");
});

test("handleHook: a held MCP send, approved, then retried through PreToolUse and PostToolUse settles the approved row as sent with its receipt", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(fakeVerifier());
  try {
    addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", MC_T0);
    const held = viaHook(db, home, mailHook("PreToolUse", "toolu_synthetic_held"), MC_T0);
    assert.equal(held.exit_code, 2, JSON.stringify(held));
    const id = HELD_TEXT.exec(JSON.parse(held.stdout).hookSpecificOutput?.permissionDecisionReason ?? "")?.[1];
    assert.ok(id, held.stdout);
    const hold = getAction(db, id) as ActionRow;
    assert.equal(hold.recipient_or_target, "person@example.test");
    const req: RelaxRequest = { kind: "action_approve", what: relaxWhat("action_approve", { action_id: id, payload_sha256: String(hold.payload_sha256) }), statement: "Send the held message? Approve only what you started." };
    const proof = await fakeApprovalPort({ method: "touch_id", now: () => MC_T0 + MIN }).confirm(req);
    assert.ok(!("refused" in proof));
    const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), MC_T0 + MIN);
    assert.ok(approveActionRow(db, id, String(hold.payload_sha256), { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0 + MIN).ok);

    // The retry: the guard lets it through and consumes the approval, then the tool's reply arrives.
    assert.equal(viaHook(db, home, mailHook("PreToolUse", "toolu_synthetic_retry"), MC_T0 + 2 * MIN).exit_code, 0);
    assert.equal(getAction(db, id)?.approval_consumed_at, MC_T0 + 2 * MIN);
    assert.equal(viaHook(db, home, mailHook("PostToolUse", "toolu_synthetic_retry"), MC_T0 + 2 * MIN + 800).exit_code, 0);

    assert.equal(count(db), 1, JSON.stringify(rows(db)));
    const row = getAction(db, id) as ActionRow;
    assert.equal(row.status, "sent");
    assert.equal(row.recipient_or_target, "person@example.test");
    assert.equal(row.payload_sha256, hold.payload_sha256);
    assert.equal(row.receipt_url, "gmail:18c2f0a1b2c3d4e5");
    assert.equal(row.call_id, "toolu_synthetic_retry");
    // Half an hour later the sweep leaves a settled row alone (it never reads as unconfirmed).
    expireActions(db, MC_T0 + 40 * MIN);
    assert.equal(getAction(db, id)?.status, "sent");
  } finally {
    setGuardVerifier(null);
  }
});

/** A Claude Code Bash call as the hook client posts it; PostToolUse carries a `git push` reply to example/widgets. */
function bashHook(event: "PreToolUse" | "PostToolUse", call_id: string, command: string, cwd = HOOK_REPO): HookInput {
  return parseHookInput("claude", event, {
    session_id: SESSION, cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: call_id,
    ...(event === "PostToolUse"
      ? { tool_response: { stdout: "To https://github.com/example/widgets.git\n   1111111..2222222  main -> main\n", stderr: "", interrupted: false } }
      : {}),
  }, new Map())!;
}

test("handleHook: an approved push settles its row when the result comes back; no second row, nothing turns unconfirmed; one that also writes a file is refused", async () => {
  for (const command of ["git push origin main 2>&1 | tee push.log", "git push origin main && echo done > done.txt"]) {
    const { db, home } = tmpDb();
    addBoundary(db, "require_approval_public_push", {}, "approve", "human_cli", MC_T0);
    const refused = viaHook(db, home, bashHook("PreToolUse", "toolu_synthetic_push_two", command), MC_T0);
    assert.equal(refused.exit_code, 2, command);
    assert.match(refused.stdout, /Align did not hold this send for approval and did not run it/, command);
    assert.equal(count(db), 0, command);
  }
  for (const command of ["git push origin main", "git push origin main 2>&1 | tail -5"]) {
    const repo = fakeWorktreeRepo("widgets", "main");
    fs.writeFileSync(path.join(repo.gitDir, "config"), '[remote "origin"]\n\turl = https://github.com/example/widgets.git\n');
    fs.writeFileSync(path.join(repo.gitDir, "refs/heads/main"), `${"2".repeat(40)}\n`);
    const { db, home } = tmpDb();
    setGuardVerifier(fakeVerifier());
    try {
      addBoundary(db, "require_approval_public_push", {}, "approve", "human_cli", MC_T0);
      const held = viaHook(db, home, bashHook("PreToolUse", "toolu_synthetic_push_held", command, repo.main), MC_T0);
      assert.equal(held.exit_code, 2, JSON.stringify(held));
      const id = /\(`(ea_[0-9a-f]{12})`\)/.exec(held.stdout)?.[1];
      assert.ok(id, held.stdout);
      const hold = getAction(db, id) as ActionRow;
      const req: RelaxRequest = { kind: "action_approve", what: relaxWhat("action_approve", { action_id: id, payload_sha256: String(hold.payload_sha256) }), statement: "Push the held commit? Approve only what you started." };
      const proof = await fakeApprovalPort({ method: "touch_id", now: () => MC_T0 + MIN }).confirm(req);
      assert.ok(!("refused" in proof));
      const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), MC_T0 + MIN);
      assert.ok(approveActionRow(db, id, String(hold.payload_sha256), { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0 + MIN).ok);

      assert.equal(viaHook(db, home, bashHook("PreToolUse", "toolu_synthetic_push_retry", command, repo.main), MC_T0 + 2 * MIN).exit_code, 0, command);
      assert.equal(getAction(db, id)?.call_id, "toolu_synthetic_push_retry", "the approval is consumed under the id PreToolUse saw");
      assert.equal(viaHook(db, home, bashHook("PostToolUse", "toolu_synthetic_push_retry", command, repo.main), MC_T0 + 2 * MIN + 800).exit_code, 0);

      assert.equal(count(db), 1, `${command}: ${JSON.stringify(rows(db))}`);
      const row = getAction(db, id) as ActionRow;
      assert.equal(row.status, "sent", command);
      assert.match(String(row.receipt_url), /^git:.*widgets.*main@2222222/);
      assert.equal(row.call_id, "toolu_synthetic_push_retry", "the id of the result");
      expireActions(db, MC_T0 + 40 * MIN);
      assert.equal(getAction(db, id)?.status, "sent", "the sweep leaves the settled row alone");
      assert.equal(count(db), 1);
    } finally {
      setGuardVerifier(null);
    }
  }
});

test("two pushes in one command share a call id but get one row each, each with its own ref line", () => {
  const { db } = tmpDb();
  const calls = shellOutbound("git push origin feat && git push upstream main", "/synthetic/relay-refactor", null);
  assert.equal(calls.length, 2);
  const out = [
    "To https://github.com/example/widgets.git",
    " * [new branch]      feat -> feat",
    "To https://github.com/example/upstream-widgets.git",
    "   1111111..2222222  main -> main",
    "",
  ].join("\n");
  const a = result(db, { call: calls[0], call_id: "call_two_pushes", output: out });
  const b = result(db, { call: calls[1], call_id: "call_two_pushes", output: out });
  assert.notEqual(a?.action_id, b?.action_id);
  assert.equal(a?.receipt_url, "git:https://github.com/example/widgets.git feat");
  assert.equal(b?.receipt_url, "git:https://github.com/example/upstream-widgets.git main@2222222");
  // Reading the event again updates both rows and adds none.
  result(db, { call: calls[0], call_id: "call_two_pushes", output: out });
  result(db, { call: calls[1], call_id: "call_two_pushes", output: out });
  assert.equal(count(db), 2);
});

test("two comments on one pull request in one command (a && b) are two ledger rows, and reading the event again adds none", () => {
  const { db } = tmpDb();
  const repo = "/synthetic/relay-refactor";
  const command = 'gh pr comment 12 --body "first synthetic note" && gh pr comment 12 --body "second synthetic note"';
  const ev: ExecEventInput = {
    session_id: SESSION, harness: "claude-code", repo_root: repo, git_branch: "main", cwd: repo, call_id: "toolu_synthetic_two_comments",
    kind: "shell", tool_name: "Bash", target: command, args: { command }, status: "ok",
    output: "https://github.com/example/widgets/pull/12#issuecomment-1\nhttps://github.com/example/widgets/pull/12#issuecomment-2\n", ts: MC_T0,
  };
  ingestEvent(db, ev, MC_T0);
  const first = rows(db);
  assert.equal(first.length, 2, "each send keeps its own row (same channel, operation and target, same call id)");
  assert.notEqual(first[0].payload_sha256, first[1].payload_sha256);
  // The transcript reader's reading of the same call: both rows are found again, none added.
  ingestEvent(db, { ...ev, status: "unconfirmed", output: null }, MC_T0 + MIN);
  assert.equal(count(db), 2);
  assert.deepEqual(rows(db).map((r) => r.status).sort(), ["sent", "sent"]);
});

test("a used approval whose result never came becomes unconfirmed after RETRY_MATCH_MS, and its result read later still settles it", async () => {
  const { db } = tmpDb();
  const now = MC_T0 + 10 * DAY;
  const c = call({ subject_or_summary: "approved then lost" });
  const row = await approvedHold(db, c, now - 2 * RETRY_MATCH_MS, "call_held_lost");
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, c.payload_sha256, "call_retry_lost", now - RETRY_MATCH_MS - 1), row.action_id);
  // Inside the window it still waits for its result.
  assert.deepEqual(expireActions(db, now - RETRY_MATCH_MS), { expired: 0, pruned: 0 });
  assert.equal(getAction(db, row.action_id)?.status, "approved");
  assert.deepEqual(expireActions(db, now), { expired: 1, pruned: 0 });
  assert.equal(getAction(db, row.action_id)?.status, "unconfirmed");
  assert.equal(getAction(db, row.action_id)?.updated_at, now);
  // The transcript reader's result of the retry's call id settles the same row.
  const settled = result(db, { call: c, call_id: "call_retry_lost", ts: now + MIN, output: null, status: "ok" });
  assert.equal(settled?.action_id, row.action_id);
  assert.equal(settled?.status, "sent");
  assert.equal(count(db), 1);
});

// ---- Receipts ---------------------------------------------------------------------------------------------------------

test("receipts per channel", () => {
  const cases: [Parameters<typeof receiptFrom>[0], string, string | null][] = [
    ["github_pr", "Creating pull request for feat into main in example/widgets\n\nhttps://github.com/example/widgets/pull/42\n", "https://github.com/example/widgets/pull/42"],
    ["github_pr", "Warning: 2 uncommitted changes\nhttps://github.com/example/widgets/pull/7\nhttps://github.com/example/widgets/pull/43\n", "https://github.com/example/widgets/pull/43"],
    ["github_pr", "\u2713 Merged pull request example/widgets#42 (Synthetic change)\n\u2713 Deleted branch feat\n", "https://github.com/example/widgets/pull/42"],
    ["github_pr", "\u2713 Merged pull request #42 (Synthetic change)\n", "github:#42"],
    ["github_pr", "remote: Create a pull request for 'feat' on GitHub by visiting:\nremote:      https://github.com/example/widgets/pull/new/feat\n", "https://github.com/example/widgets/pull/new/feat"],
    ["github_push", "To https://github.com/example/widgets.git\n   1a2b3c4..5d6e7f8  main -> main\n", "git:https://github.com/example/widgets.git main@5d6e7f8"],
    ["github_push", "To github.com:example/widgets.git\n + 1a2b3c4...9f8e7d6 feat -> feat (forced update)\n", "git:github.com:example/widgets.git feat@9f8e7d6"],
    ["github_push", "To git@github.com:example/widgets.git\n * [new tag]         v1.2.3 -> v1.2.3\n", "git:github.com:example/widgets.git v1.2.3"],
    ["github_push", "To ssh://git@git.example.test:2222/team/widgets.git\n   1a2b3c4..5d6e7f8  main -> main\n", "git:ssh://git.example.test:2222/team/widgets.git main@5d6e7f8"],
    ["github_push", "To https://github.com/example/widgets.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n", null],
    ["github_push", "Everything up-to-date\n", null],
    ["email", '{"id":"18c2f0a1b2c3d4e5","threadId":"18c2f0a1b2c3d4e5","labelIds":["SENT"]}', "gmail:18c2f0a1b2c3d4e5"],
    ["email", '"{\\"id\\":\\"18c2f0a1b2c3d4e6\\",\\"threadId\\":\\"18c2f0a1b2c3d4e0\\"}"', "gmail:18c2f0a1b2c3d4e6"],
    ["email", '{"messageId":"synthetic-message"}', null],
    ["gdrive", '{"id":"1SyntheticDocId","webViewLink":"https://docs.google.com/document/d/1SyntheticDocId/edit?usp=drivesdk"}', "https://docs.google.com/document/d/1SyntheticDocId/edit"],
    ["gdrive", "Uploaded: https://drive.google.com/file/d/1SyntheticFileId/view.", "https://drive.google.com/file/d/1SyntheticFileId/view"],
    ["slack", '{"ok":true,"channel":"C0SYNTH01","ts":"1700000000.123456","message":{"text":"Synthetic"}}', "slack:C0SYNTH01/1700000000.123456"],
    ["slack", "Posted: https://example-team.slack.com/archives/C0SYNTH01/p1700000000123456?thread_ts=1700000000.000100&cid=C0SYNTH01", "https://example-team.slack.com/archives/C0SYNTH01/p1700000000123456"],
    ["chat", '{"channel":"C0SYNTH02","ts":"1700000001.000200"}', "slack:C0SYNTH02/1700000001.000200"],
    ["package_registry", "npm notice Publishing to https://registry.npmjs.org/ with tag latest\n+ @example/widgets@1.2.3\n", "npm:@example/widgets@1.2.3"],
    ["package_registry", "+ synthetic-widgets@0.4.0-beta.1\n", "npm:synthetic-widgets@0.4.0-beta.1"],
    ["cloud_vm", "Created [https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a/instances/synthetic-vm].\nNAME  ZONE\n", "https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a/instances/synthetic-vm"],
    ["issue_tracker", '{"identifier":"SYN-12","url":"https://tracker.example.test/synthetic/issue/SYN-12"}', "https://tracker.example.test/synthetic/issue/SYN-12"],
    ["other", "Done, see https://example.test/receipts/123.", "https://example.test/receipts/123"],
    ["other", "nothing to see", null],
    ["other", "", null],
  ];
  for (const [channel, output, want] of cases) assert.equal(receiptFrom(channel, output), want, `${channel}: ${output}`);
  assert.equal(receiptFrom("email", null), null);
});

test("receipts: credentials, queries and terminal escapes are removed; file: URLs and local paths are never receipts", () => {
  const token = plantedToken(0x5eed_a002);
  const push = receiptFrom("github_push", `To https://x-access-token:${token}@github.com/example/widgets.git\n   1a2b3c4..5d6e7f8  main -> main\n`);
  assert.equal(push, "git:https://github.com/example/widgets.git main@5d6e7f8");
  assert.equal(receiptFrom("github_push", `To https://${token}@github.com/example/widgets.git?token=${token}\n   1a2b3c4..5d6e7f8  main -> main\n`), "git:https://github.com/example/widgets.git main@5d6e7f8");
  assert.equal(receiptFrom("other", `Uploaded to https://sampleuser:${token}@files.example.test/x?sig=${token}#frag`), "https://files.example.test/x");
  assert.equal(receiptFrom("github_pr", `${ESC}[32mhttps://github.com/example/widgets/pull/7${ESC}[0m\n`), "https://github.com/example/widgets/pull/7");
  // Local remotes and file: URLs: no receipt, and nothing local leaks through the fallback.
  for (const remote of ["/synthetic/remote.git", "../sibling.git", "file:///synthetic/remote.git", "C:\\synthetic\\remote.git", "~/synthetic.git"]) {
    assert.equal(receiptFrom("github_push", `To ${remote}\n   1a2b3c4..5d6e7f8  main -> main\n`), null, remote);
  }
  assert.equal(receiptFrom("other", "Saved to file:///synthetic/home/report.txt"), null);
  assert.equal(receiptFrom("gdrive", "Saved to /Users/sampleuser/synthetic/report.txt"), null);
  assert.equal(receiptFrom("other", "See http://example.test/insecure"), null, "only https");
  for (const bad of ["file:///synthetic/x", "/Users/sampleuser/x", "C:\\synthetic\\x", "~/x", "http://example.test/x", "https://example.test/a b", "git:/synthetic/remote.git", "gmail:", `https://example.test/${"a".repeat(300)}`]) {
    assert.equal(safeReceipt(bad), null, bad);
  }
  for (const good of ["https://example.test/x", "gmail:18c2f0a1b2c3d4e5", "slack:C0SYNTH01/1700000000.123456", "npm:@example/widgets@1.2.3", "github:#42", "git:https://github.com/example/widgets.git main@5d6e7f8"]) {
    assert.equal(safeReceipt(good), good, good);
  }
  // A receipt the scrub would change is not stored at all.
  assert.equal(safeReceipt(`https://example.test/${token}`), null);
});

test("credentials in a URL path (a Discord webhook, a Telegram bot token) are never stored: not in the recipient, the summary or the receipt", () => {
  const { db } = tmpDb();
  const discordToken = mixed(seeded(0x5eed_d15c), 68);
  const botToken = `${mixed(seeded(0x5eed_7e1e), 35)}`;
  const discord = `https://discord.com/api/webhooks/123456789012345678/${discordToken}`;
  const telegram = `https://api.telegram.org/bot123456789:${botToken}/sendMessage`;
  // The fallback receipt drops them, on every channel that falls back.
  for (const ch of ["other", "chat", "slack", "deploy"] as const) {
    assert.equal(receiptFrom(ch, `POST ${discord}\n{"type":1}`), null, ch);
    assert.equal(receiptFrom(ch, `POST ${telegram}\n{"ok":true}`), null, ch);
  }
  assert.equal(safeReceipt(discord), null);
  assert.equal(safeReceipt(telegram), null);
  assert.equal(safeReceipt("https://discord.com/channels/123456789012345678"), "https://discord.com/channels/123456789012345678", "a plain Discord link stays");
  // A curl post through ingest: the stored row names neither token anywhere.
  for (const [i, url] of [discord, telegram, discord.replace("discord.com", "discordapp.com")].entries()) {
    const command = `curl -X POST -H 'Content-Type: application/json' -d '{"content":"Synthetic status"}' ${url}`;
    ingestEvent(db, {
      session_id: SESSION, harness: "claude-code", repo_root: "/synthetic/relay-refactor", git_branch: "main", cwd: "/synthetic/relay-refactor", call_id: `toolu_synthetic_post_${i}`,
      kind: "shell", tool_name: "Bash", target: command, args: { command }, status: "ok", output: `POST ${url}\n{"id":"1"}`, ts: MC_T0 + i * MIN,
    }, MC_T0 + i * MIN);
  }
  const stored = JSON.stringify(rows(db));
  assert.equal(count(db), 3, stored);
  for (const secret of [discordToken, botToken]) assert.ok(!stored.includes(secret.slice(0, 20)), "no token in any stored field");
  assert.ok(rows(db).every((r) => r.receipt_url === null));
});

test("receipts: only the last 16 KB is read, and the fallback URL only in the last 4 KB", () => {
  const url = "https://github.com/example/widgets/pull/9";
  assert.equal(receiptFrom("github_pr", `${url}\n${"x".repeat(RECEIPT_SCAN_CHARS)}`), null, "a PR URL before the last 16 KB is not read");
  assert.equal(receiptFrom("github_pr", `${url}\n${"x\n".repeat((RECEIPT_SCAN_CHARS - 100) / 2)}`), url, "within the last 16 KB it is");
  assert.equal(receiptFrom("other", `https://example.test/early\n${"y".repeat(RECEIPT_FALLBACK_CHARS)}`), null);
  assert.equal(receiptFrom("other", `${"y".repeat(RECEIPT_SCAN_CHARS)}\nhttps://example.test/late`), "https://example.test/late");
});

test("an email that quotes a pull request URL is not a pull request: its receipt is a plain URL and the session's PR number stays", () => {
  const { db } = tmpDb();
  seedSession(db, { session_id: SESSION });
  const row = result(db, { call: call(), output: "Sent. It mentions https://github.com/example/widgets/pull/42 in the body." });
  assert.equal(row?.receipt_url, "https://github.com/example/widgets/pull/42", "the fallback URL");
  assert.equal((db.prepare("SELECT pr_number FROM sessions WHERE session_id = ?").get(SESSION) as { pr_number: number | null }).pr_number, null);
});

test("a pull request URL receipt sets sessions.pr_number for that session only", () => {
  const { db } = tmpDb();
  seedSession(db, { session_id: SESSION });
  seedSession(db, { session_id: "ses_synthetic_ledger_other" });
  const pr = call({ class: "send", channel: "github_pr", operation: "pr_create", source: "shell", recipient_or_target: "the repository", subject_or_summary: "Synthetic change" });
  result(db, { call: pr, output: "https://github.com/example/widgets/pull/42\n" });
  const prOf = (id: string) => (db.prepare("SELECT pr_number FROM sessions WHERE session_id = ?").get(id) as { pr_number: number | null }).pr_number;
  assert.equal(prOf(SESSION), 42);
  assert.equal(prOf("ses_synthetic_ledger_other"), null);
  // A newer PR from the same session replaces it; a failed one does not.
  result(db, { call: call({ ...pr, subject_or_summary: "Second change" }), output: "https://github.com/example/widgets/pull/43\n", call_id: "call_pr_2" });
  assert.equal(prOf(SESSION), 43);
  result(db, { call: call({ ...pr, subject_or_summary: "Third change" }), status: "error", output: "https://github.com/example/widgets/pull/44\n", call_id: "call_pr_3" });
  assert.equal(prOf(SESSION), 43);
  // gh pr merge with the repository named: the merged PR.
  const merge = call({ class: "public_push", channel: "github_pr", operation: "pr_merge", source: "shell", recipient_or_target: "the repository #45", subject_or_summary: "gh pr merge" });
  result(db, { call: merge, output: "\u2713 Merged pull request example/widgets#45 (Synthetic)\n", call_id: "call_pr_merge" });
  assert.equal(prOf(SESSION), 45);
});

// ---- Retry after approval ----------------------------------------------------------------------------------------------

test("a retry's result settles the approved row it consumed (by call id), keeping the approval fields", async () => {
  const { db } = tmpDb();
  const c = call();
  const approved = await approvedHold(db, c, MC_T0);
  const taken = takeApproval(db, fakeVerifier(), SESSION, c.payload_sha256, "call_retry_1", MC_T0 + MIN);
  assert.equal(taken, approved.action_id);
  const row = result(db, { call: c, call_id: "call_retry_1", output: '{"id":"18c2f0a1b2c3d4e7","threadId":"18c2f0a1b2c3d4e7"}', ts: MC_T0 + MIN + 500 });
  assert.equal(row?.action_id, approved.action_id);
  assert.equal(row?.status, "sent");
  assert.equal(row?.receipt_url, "gmail:18c2f0a1b2c3d4e7");
  assert.equal(row?.approved_by, "human_cli");
  assert.equal(row?.approval_proof_id, approved.approval_proof_id);
  assert.equal(row?.approval_consumed_at, MC_T0 + MIN);
  assert.equal(row?.checks_json, approved.checks_json, "the hold's checks stay");
  assert.equal(count(db), 1);
});

test("a retry with no call id matches the approved row consumed in the last 10 minutes, never an older one", async () => {
  const { db } = tmpDb();
  const c = call();
  const approved = await approvedHold(db, c, MC_T0, null);
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, c.payload_sha256, null, MC_T0 + MIN), approved.action_id);
  const row = result(db, { call: c, call_id: null, status: "error", output: "synthetic failure", ts: MC_T0 + MIN + 1_000 });
  assert.equal(row?.action_id, approved.action_id);
  assert.equal(row?.status, "failed");

  const late = call({ subject_or_summary: "Late retry" });
  const second = await approvedHold(db, late, MC_T0, null);
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, late.payload_sha256, null, MC_T0 + MIN), second.action_id);
  const after = result(db, { call: late, call_id: null, ts: MC_T0 + MIN + RETRY_MATCH_MS + 1 });
  assert.notEqual(after?.action_id, second.action_id, "a result more than 10 minutes after the approval was used is another call");
  assert.equal(getAction(db, second.action_id)?.status, "approved");
});

test("holds, unused approvals, blocked and denied rows never match a result: those calls never ran", async () => {
  const { db } = tmpDb();
  const c = call();
  // A hold with this call id.
  const held = openPendingAction(db, { session_id: SESSION, harness: "claude-code", mission_id: MISSION, call_id: "call_never_ran", call: c, checks: [], reason: "require_approval_external_send" }, MC_T0, "darwin");
  const r1 = result(db, { call: c, call_id: "call_never_ran" });
  assert.notEqual(r1?.action_id, held.action_id);
  assert.equal(getAction(db, held.action_id)?.status, "pending_approval");
  // An approval nobody used yet.
  const other = call({ subject_or_summary: "Unused approval" });
  const approved = await approvedHold(db, other, MC_T0, "call_unused");
  const r2 = result(db, { call: other, call_id: "call_unused" });
  assert.notEqual(r2?.action_id, approved.action_id);
  assert.equal(getAction(db, approved.action_id)?.status, "approved");
  assert.equal(getAction(db, approved.action_id)?.approval_consumed_at, null);
  // A blocked call.
  const blockedCall = call({ subject_or_summary: "Blocked" });
  const blocked = recordBlocked(db, { session_id: SESSION, harness: "claude-code", mission_id: MISSION, call_id: "call_blocked", call: blockedCall, reason_label: "secret" }, MC_T0);
  const r3 = result(db, { call: blockedCall, call_id: "call_blocked" });
  assert.notEqual(r3?.action_id, blocked.action_id);
  assert.deepEqual(getAction(db, blocked.action_id), blocked, "the blocked row is not rewritten");
  // A denied hold.
  const deniedCall = call({ subject_or_summary: "Denied" });
  const deniedHold = openPendingAction(db, { session_id: SESSION, harness: "claude-code", mission_id: MISSION, call_id: "call_denied", call: deniedCall, checks: [], reason: "x" }, MC_T0, "darwin");
  assert.ok(denyAction(db, deniedHold.action_id, MC_T0 + 1).ok);
  const r4 = result(db, { call: deniedCall, call_id: "call_denied" });
  assert.notEqual(r4?.action_id, deniedHold.action_id);
  assert.equal(getAction(db, deniedHold.action_id)?.status, "denied");
});

// ---- CLI rows -----------------------------------------------------------------------------------------------------------

test("recordExternalAction: a CLI row under align-cli, scrubbed, with an https receipt kept and a file: receipt dropped", () => {
  const { db } = tmpDb();
  const sha = "a".repeat(64);
  const token = plantedToken(0x5eed_a003);
  const row = recordExternalAction(db, {
    channel: "github_pr", operation: "pr_comment", recipient_or_target: "example/widgets#42", subject_or_summary: `Update ${token}`, status: "sent",
    receipt_url: "https://github.com/example/widgets/pull/42#issuecomment-1", payload_sha256: sha, mission_id: MISSION,
  }, MC_T0);
  assert.equal(row.session_id, CLI_ACTOR);
  assert.equal(row.harness, "align-cli");
  assert.equal(row.status, "sent");
  assert.equal(row.receipt_url, "https://github.com/example/widgets/pull/42");
  assert.equal(row.subject_or_summary?.includes(token), false);
  assert.equal(row.mission_id, MISSION);
  const local = recordExternalAction(db, { channel: "other", operation: "upload", recipient_or_target: "x", subject_or_summary: null, status: "sent", receipt_url: "file:///synthetic/x", payload_sha256: sha, mission_id: null }, MC_T0);
  assert.equal(local.receipt_url, null);
  const failed = recordExternalAction(db, { channel: "github_pr", operation: "pr_comment", recipient_or_target: "x", subject_or_summary: null, status: "failed", receipt_url: "https://example.test/x", payload_sha256: sha, mission_id: null }, MC_T0);
  assert.equal(failed.receipt_url, null, "a failed send has no receipt");
  const bad = { channel: "github_pr", operation: "x", recipient_or_target: "x", subject_or_summary: null, status: "sent", receipt_url: null, payload_sha256: sha, mission_id: null } as const;
  assert.throws(() => recordExternalAction(db, { ...bad, channel: "fax" as never }, MC_T0), TypeError);
  assert.throws(() => recordExternalAction(db, { ...bad, status: "drafted" as never }, MC_T0), TypeError);
  assert.throws(() => recordExternalAction(db, { ...bad, payload_sha256: "x" }, MC_T0), TypeError);
  assert.throws(() => recordExternalAction(db, bad, Number.NaN), TypeError);
  assert.equal(count(db), 3);
});

// ---- Expiry and pruning -------------------------------------------------------------------------------------------------

test("expiry through pruneMissionControl: stale holds and unused approvals expire, rows past 180 days go, nothing else changes", async () => {
  const { db } = tmpDb();
  const now = MC_T0 + 200 * DAY;
  const hold = (ts: number, subject: string) =>
    openPendingAction(db, { session_id: SESSION, harness: "claude-code", mission_id: MISSION, call_id: null, call: call({ subject_or_summary: subject }), checks: [], reason: "x" }, ts, "darwin");
  const staleHold = hold(now - PENDING_TTL_MS, "stale hold");
  const liveHold = hold(now - PENDING_TTL_MS + 1, "live hold");
  // The phone token's expiry (approval_expires_at) is never what decides.
  const tokenLate = hold(now - PENDING_TTL_MS - MIN, "token says later");
  setApprovalToken(db, tokenLate.action_id, "b".repeat(64), now + DAY);
  const tokenEarly = hold(now - MIN, "token says earlier");
  setApprovalToken(db, tokenEarly.action_id, "c".repeat(64), now - DAY);
  const staleApproval = await approvedHold(db, call({ subject_or_summary: "stale approval" }), now - APPROVED_TTL_MS, null);
  const liveApproval = await approvedHold(db, call({ subject_or_summary: "live approval" }), now - APPROVED_TTL_MS + 1, null);
  const usedCall = call({ subject_or_summary: "used approval" });
  const used = await approvedHold(db, usedCall, now - 2 * APPROVED_TTL_MS, null);
  assert.equal(takeApproval(db, fakeVerifier(), SESSION, usedCall.payload_sha256, null, now - 2 * APPROVED_TTL_MS + 1), used.action_id);
  const blocked = recordBlocked(db, { session_id: SESSION, harness: "claude-code", mission_id: MISSION, call_id: null, call: call({ subject_or_summary: "blocked" }), reason_label: "em_dash" }, now - 100 * DAY);
  const denied = hold(now - 2 * DAY, "denied");
  denyAction(db, denied.action_id, now - 2 * DAY + 1);
  const sent = result(db, { call: call({ subject_or_summary: "sent" }), call_id: "call_sent", ts: now - 179 * DAY }) as ActionRow;
  const ancient = result(db, { call: call({ subject_or_summary: "ancient" }), call_id: "call_ancient", ts: now - ACTIONS_RETENTION_MS - 1 }) as ActionRow;
  const ancientHold = hold(now - ACTIONS_RETENTION_MS - DAY, "ancient hold");

  const r = pruneMissionControl(db, now);
  assert.equal(r.external_actions, 2, "the ancient sent row and the ancient hold are deleted");
  assert.equal(r.external_actions_expired, 4, "the stale hold, the hold whose token says later, the unused stale approval, and the used approval with no result");
  const status = (id: string) => getAction(db, id)?.status;
  assert.equal(status(staleHold.action_id), "expired");
  assert.equal(getAction(db, staleHold.action_id)?.updated_at, now);
  assert.equal(status(liveHold.action_id), "pending_approval");
  assert.equal(status(tokenLate.action_id), "expired");
  assert.equal(status(tokenEarly.action_id), "pending_approval");
  assert.equal(status(staleApproval.action_id), "expired");
  assert.equal(status(liveApproval.action_id), "approved");
  assert.equal(status(used.action_id), "unconfirmed", "a consumed approval whose result never came is not waiting any more");
  assert.deepEqual(getAction(db, blocked.action_id), blocked, "a blocked row is never rewritten");
  assert.equal(status(denied.action_id), "denied");
  assert.equal(status(sent.action_id), "sent");
  assert.equal(getAction(db, ancient.action_id), null);
  assert.equal(getAction(db, ancientHold.action_id), null);
  // A second run changes nothing; the 30-second sweep runs the same rules.
  assert.deepEqual(expireActions(db, now), { expired: 0, pruned: 0 });
  const later = now + APPROVED_TTL_MS;
  sweep(db, later);
  assert.equal(status(liveApproval.action_id), "expired");
  assert.equal(status(liveHold.action_id), "expired");
  assert.deepEqual(getAction(db, blocked.action_id), blocked);
});

// ---- Listing ------------------------------------------------------------------------------------------------------------

test("listActions filters by mission, session, repository, window, status and channel, newest first, within the limit", () => {
  const { db } = tmpDb();
  seedSession(db, { session_id: "ses_list_a", repo_root: "/synthetic/relay-refactor" });
  seedSession(db, { session_id: "ses_list_b", repo_root: "/synthetic/other-repo" });
  const add = (o: { session: string; mission: string | null; ts: number; channel?: string; status?: "ok" | "error" | "unconfirmed"; n: number }) =>
    result(db, {
      session: o.session, mission: o.mission, ts: o.ts, status: o.status ?? "ok", call_id: `call_list_${o.n}`,
      call: call({ channel: o.channel ?? "email", subject_or_summary: `row ${o.n}` }),
    }) as ActionRow;
  const a1 = add({ session: "ses_list_a", mission: MISSION, ts: MC_T0 - 3 * DAY, n: 1 });
  const a2 = add({ session: "ses_list_a", mission: MISSION, ts: MC_T0 - 2 * MIN, n: 2, channel: "slack" });
  const a3 = add({ session: "ses_list_a", mission: MISSION, ts: MC_T0 - MIN, n: 3, status: "error" });
  const b1 = add({ session: "ses_list_b", mission: "ms_0000cccc0000cccc", ts: MC_T0 - 30 * MIN, n: 4 });
  const old = add({ session: "ses_list_a", mission: MISSION, ts: MC_T0 - 40 * DAY, n: 5 });
  const ids = (xs: ActionRow[]) => xs.map((x) => x.action_id);

  assert.deepEqual(ids(listActions(db, { since: 0, limit: 50 })), ids([a3, a2, b1, a1, old]), "newest first");
  assert.deepEqual(ids(listActions(db, { mission_id: MISSION, since: MC_T0 - 7 * DAY, limit: 50 })), ids([a3, a2, a1]));
  assert.deepEqual(ids(listActions(db, { mission_id: MISSION, since: MC_T0 - DAY, limit: 50 })), ids([a3, a2]), "the window");
  assert.deepEqual(ids(listActions(db, { session_id: "ses_list_b", since: 0, limit: 50 })), ids([b1]));
  assert.deepEqual(ids(listActions(db, { repo_root: "/synthetic/relay-refactor", since: MC_T0 - 7 * DAY, limit: 50 })), ids([a3, a2, a1]));
  assert.deepEqual(ids(listActions(db, { since: 0, status: ["failed"], limit: 50 })), ids([a3]));
  assert.deepEqual(ids(listActions(db, { since: 0, status: ["failed", "sent"], channel: "email", limit: 50 })), ids([a3, b1, a1, old]));
  assert.deepEqual(ids(listActions(db, { since: 0, channel: "slack", limit: 50 })), ids([a2]));
  assert.deepEqual(ids(listActions(db, { since: 0, limit: 2 })), ids([a3, a2]));
  assert.equal(listActions(db, { since: 0, limit: 0 }).length, 1, "the limit is at least 1");
  assert.equal(listActions(db, { since: 0, limit: 10_000 }).length, 5);
  // The clamp itself, read from the bound LIMIT (five rows cannot show a cap of 500).
  const boundLimit = (limit: number) => listActionsQuery({ since: 0, limit })?.args.at(-1);
  assert.equal(boundLimit(10_000), LIST_ACTIONS_MAX, "at most LIST_ACTIONS_MAX");
  assert.equal(boundLimit(LIST_ACTIONS_MAX + 1), LIST_ACTIONS_MAX);
  assert.equal(boundLimit(LIST_ACTIONS_MAX), LIST_ACTIONS_MAX);
  assert.equal(boundLimit(0), 1, "at least 1");
  assert.equal(boundLimit(-5), 1);
  assert.equal(boundLimit(2.9), 2, "whole rows");
  assert.match(listActionsQuery({ since: 0, limit: 3 })!.sql, /LIMIT \?$/);
  assert.deepEqual(listActions(db, { since: 0, status: [], limit: 50 }), []);
  assert.deepEqual(listActions(db, { since: 0, status: ["nonsense" as ActionStatus], limit: 50 }), []);
  assert.deepEqual(listActions(db, { since: 0, channel: "fax" as never, limit: 50 }), []);
  assert.throws(() => listActions(db, { since: Number.NaN, limit: 5 }), TypeError);
  assert.throws(() => listActions(db, { since: 0, limit: Number.NaN }), TypeError);
});

test("listActions reads through the ledger's indexes (the plan of the text listActions runs)", () => {
  const { db } = tmpDb();
  const plan = (f: Parameters<typeof listActionsQuery>[0]) => {
    const q = listActionsQuery(f);
    assert.ok(q);
    return (db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[]).map((r) => r.detail).join(" | ");
  };
  assert.match(plan({ since: 0, mission_id: MISSION, limit: 5 }), /ext_actions_mission/);
  assert.match(plan({ since: 0, status: ["sent"], limit: 5 }), /ext_actions_(status|ts)/);
  assert.match(plan({ since: 0, limit: 5 }), /ext_actions_ts/);
  assert.match(plan({ since: 0, session_id: SESSION, limit: 5 }), /ext_actions_(hold|call|ts)/);
  assert.match(plan({ since: 0, mission_id: MISSION, status: ["pending_approval", "approved"], limit: 500 }), /ext_actions_(mission|status)/);
  for (const f of [{ since: 0, mission_id: MISSION, limit: 5 }, { since: 0, limit: 5 }, { since: 0, session_id: SESSION, limit: 5 }]) {
    assert.doesNotMatch(plan(f), /^SCAN external_actions\b|\| SCAN external_actions\b/, JSON.stringify(f));
  }
  assert.equal(listActionsQuery({ since: 0, status: [], limit: 5 }), null);
});
