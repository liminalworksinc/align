import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { DEFAULT_LIMITS } from "../../src/supervision/v3/config.ts";
import { appendHistory, beginTurn, closeAllOpen, closeConversation, closeForRule, isOpen,
  readHistory, turnMayFinish } from "../../src/supervision/v3/conversations.ts";
import type { ConversationKey, TurnTicket } from "../../src/supervision/v3/conversations.ts";
import { consumeGrant, issueGrant, loadOrCreateIssuerKey } from "../../src/supervision/v3/grants.ts";
import { openV3Store, policyRev } from "../../src/supervision/v3/store.ts";
import type { V3Db } from "../../src/supervision/v3/store.ts";
import type { GrantClaim, V3Config, V3Limits } from "../../src/supervision/v3/types.ts";

const start = 1_700_000_000_000;
const body = Buffer.from("request body");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const key: ConversationKey = {
  ruleId: "r_rule-1", repoId: "a".repeat(64), harness: "antigravity", session: "session-1", kind: "review",
};

interface ConversationRow {
  id: string; rule_id: string; repo_id: string; harness: string; session: string; kind: string; opened_at: number;
  expires_at: number; last_at: number; turns: number; max_turns: number; state: string; close_reason: string | null;
  history: string;
}
const row = (db: V3Db, id: string) =>
  ({ ...db.prepare("SELECT * FROM v3_conversations WHERE id = ?").get(id) }) as unknown as ConversationRow;

function setup(t: TestContext, limits: Partial<V3Limits> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "v3-"));
  const db = openV3Store(home);
  const clock = { now: start };
  const cfg: V3Config = {
    home,
    destination: {
      provider: "openai", host: "api.openai.com", path: "/v1/responses", account: "test", model: "test-model", retention: "none",
    },
    limits: { ...DEFAULT_LIMITS, ...limits },
    prices: { inputPicoPerToken: 2_000_000, outputPicoPerToken: 10_000_000, assumed: false },
    now: () => clock.now,
  };
  t.after(() => {
    try { db.close(); } catch { /* A test may have closed it. */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const begin = (over: Partial<ConversationKey> = {}, options?: { forceNew?: boolean }): TurnTicket => {
    const ticket = beginTurn(db, cfg, { ...key, ...over }, options);
    assert.equal(typeof ticket, "object", `expected a ticket, got ${String(ticket)}`);
    return ticket as TurnTicket;
  };
  return { home, db, cfg, clock, begin };
}

function grantFor(db: V3Db, home: string, conversationId: string, ruleId = key.ruleId) {
  const keys = loadOrCreateIssuerKey(home);
  const claim: GrantClaim = { kind: "dispatch", audience: "api.openai.com/v1/responses", ruleId, conversationId, turn: 1, step: 0,
    account: "synthetic test key", model: "synthetic-model",
    policyRev: policyRev(db), exact: { sha256: digest(body), byteLength: body.length } };
  const grant = issueGrant(db, keys, claim, 60_000, start);
  assert.ok(grant);
  return () => consumeGrant(db, keys.publicKey, grant, claim, body, start + 1);
}

test("the first turn opens a conversation bound to the rule, repository, session and limits", t => {
  const { db, cfg, begin } = setup(t);
  const ticket = begin();
  assert.match(ticket.conversationId, /^c_[a-f0-9]{32}$/);
  assert.deepEqual({ turn: ticket.turn, fresh: ticket.fresh }, { turn: 1, fresh: true });
  assert.deepEqual(row(db, ticket.conversationId), {
    id: ticket.conversationId, rule_id: key.ruleId, repo_id: key.repoId, harness: "antigravity", session: "session-1",
    kind: "review",
    opened_at: start, expires_at: start + cfg.limits.conversationMs, last_at: start, turns: 1,
    max_turns: cfg.limits.turnsPerConversation, state: "open", close_reason: null, history: "[]",
  });
  assert.equal(isOpen(db, ticket.conversationId, start), true);
  assert.equal(isOpen(db, "c_unknown", start), false);
});

test("later turns continue the same conversation without extending its expiry", t => {
  const { db, cfg, clock, begin } = setup(t);
  const first = begin();
  clock.now += 5 * 60_000;
  const second = begin();
  assert.deepEqual(second, { conversationId: first.conversationId, turn: 2, fresh: false });
  const stored = row(db, first.conversationId);
  assert.deepEqual([stored.turns, stored.last_at, stored.expires_at], [2, start + 5 * 60_000, start + cfg.limits.conversationMs]);

  // Another session, repository or harness is another conversation.
  const others = [begin({ session: "session-2" }), begin({ repoId: "b".repeat(64) }), begin({ harness: "other-harness" })];
  for (const other of others) assert.deepEqual([other.turn, other.fresh], [1, true]);
  assert.equal(new Set([first.conversationId, ...others.map(o => o.conversationId)]).size, 4);
  // A change from the same session in the same repository follows up in the same conversation.
  assert.deepEqual(begin({ kind: "change" }), { conversationId: first.conversationId, turn: 3, fresh: false });
  assert.equal(row(db, first.conversationId).kind, "review", "the row keeps the kind that opened it");
  assert.deepEqual(begin(), { conversationId: first.conversationId, turn: 4, fresh: false });
});

test("the turn cap refuses without closing, and forceNew then opens a fresh conversation", t => {
  const { db, cfg, begin } = setup(t, { turnsPerConversation: 2 });
  const first = begin();
  assert.equal(begin().turn, 2);
  const use = grantFor(db, cfg.home, first.conversationId);
  assert.equal(beginTurn(db, cfg, key), "turn_cap_reached");
  assert.equal(beginTurn(db, cfg, key), "turn_cap_reached");
  // The last turn may still be in flight: the conversation and its grant stay usable.
  assert.deepEqual([row(db, first.conversationId).state, row(db, first.conversationId).turns], ["open", 2]);
  assert.equal(isOpen(db, first.conversationId, start), true);
  assert.equal(use(), "ok");

  const fresh = begin({}, { forceNew: true });
  assert.notEqual(fresh.conversationId, first.conversationId);
  assert.deepEqual([fresh.turn, fresh.fresh], [1, true]);
  assert.deepEqual([row(db, first.conversationId).state, row(db, first.conversationId).close_reason], ["closed", "replaced"]);
  assert.deepEqual(begin(), { conversationId: fresh.conversationId, turn: 2, fresh: false });
});

test("forceNew replaces an open conversation below the cap and voids its grants", t => {
  const { db, cfg, begin } = setup(t);
  const first = begin();
  const use = grantFor(db, cfg.home, first.conversationId);
  const second = begin({}, { forceNew: true });
  assert.notEqual(second.conversationId, first.conversationId);
  assert.equal(second.fresh, true);
  assert.equal(row(db, first.conversationId).close_reason, "replaced");
  assert.equal(use(), "invalid");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM v3_conversations WHERE state = 'open'").get() as { n: number }).n, 1);
});

test("an expired conversation is closed and replaced at its fixed expiry", t => {
  const { db, cfg, clock, begin } = setup(t, { conversationMs: 10_000 });
  const first = begin();
  clock.now = start + 9_999;
  assert.equal(isOpen(db, first.conversationId, clock.now), true);
  assert.equal(begin().conversationId, first.conversationId);
  const use = grantFor(db, cfg.home, first.conversationId);

  clock.now = start + 10_000;
  assert.equal(isOpen(db, first.conversationId, clock.now), false);
  assert.equal(row(db, first.conversationId).state, "open");
  const second = begin();
  assert.notEqual(second.conversationId, first.conversationId);
  assert.deepEqual([second.turn, second.fresh], [1, true]);
  assert.deepEqual([row(db, first.conversationId).state, row(db, first.conversationId).close_reason], ["closed", "expired"]);
  assert.equal(row(db, second.conversationId).expires_at, start + 20_000);
  assert.equal(use(), "invalid");
});

test("a different rule for the same key closes the old conversation and opens a new one", t => {
  const { db, cfg, begin } = setup(t);
  const first = begin();
  const use = grantFor(db, cfg.home, first.conversationId);
  const second = begin({ ruleId: "r_rule-2" });
  assert.notEqual(second.conversationId, first.conversationId);
  assert.deepEqual([second.turn, second.fresh], [1, true]);
  assert.deepEqual([row(db, first.conversationId).state, row(db, first.conversationId).close_reason], ["closed", "rule_changed"]);
  assert.equal(row(db, second.conversationId).rule_id, "r_rule-2");
  assert.equal(use(), "invalid");
  assert.deepEqual(begin({ ruleId: "r_rule-2" }), { conversationId: second.conversationId, turn: 2, fresh: false });
});

test("only one conversation stays open per key: an older duplicate is closed, never continued", t => {
  const { db, cfg, begin } = setup(t);
  const first = begin();
  // A second open row for the same key cannot come from beginTurn. If one ever exists, the newest wins.
  db.prepare(`INSERT INTO v3_conversations(id, rule_id, repo_id, harness, session, kind, opened_at, expires_at, last_at,
    turns, max_turns, state) VALUES ('c_duplicate', ?, ?, ?, ?, ?, ?, ?, ?, 5, 20, 'open')`)
    .run(key.ruleId, key.repoId, key.harness, key.session, key.kind, start - 1_000, start + 60_000, start - 1_000);
  const use = grantFor(db, cfg.home, "c_duplicate");
  assert.deepEqual(begin(), { conversationId: first.conversationId, turn: 2, fresh: false });
  assert.deepEqual([row(db, "c_duplicate").state, row(db, "c_duplicate").close_reason], ["closed", "superseded"]);
  assert.equal(use(), "invalid");
});

test("a restart closes every open conversation and voids every outstanding grant", t => {
  const { db, cfg, begin } = setup(t);
  const open = [begin(), begin({ session: "session-2" }), begin({ session: "session-4", kind: "change" })];
  const already = begin({ session: "session-3" });
  assert.equal(closeConversation(db, already.conversationId, "done"), true);
  const use = grantFor(db, cfg.home, open[0].conversationId);
  const loose = grantFor(db, cfg.home, "c_not-a-stored-conversation");

  assert.equal(closeAllOpen(db, "restart"), 3);
  for (const ticket of open) {
    assert.deepEqual([row(db, ticket.conversationId).state, row(db, ticket.conversationId).close_reason], ["closed", "restart"]);
    assert.equal(isOpen(db, ticket.conversationId, start), false);
  }
  assert.equal(row(db, already.conversationId).close_reason, "done");
  assert.equal(use(), "invalid");
  assert.equal(loose(), "invalid");
  assert.equal(closeAllOpen(db, "restart"), 0);

  const after = begin();
  assert.equal(after.fresh, true);
  assert.ok(!open.some(ticket => ticket.conversationId === after.conversationId));
});

test("closing a conversation voids its outstanding grants and nothing else", t => {
  const { db, cfg, begin } = setup(t);
  const first = begin();
  const second = begin({ session: "session-2" });
  const useFirst = grantFor(db, cfg.home, first.conversationId);
  const useSecond = grantFor(db, cfg.home, second.conversationId);

  assert.equal(closeConversation(db, first.conversationId, "once"), true);
  assert.deepEqual([row(db, first.conversationId).state, row(db, first.conversationId).close_reason], ["closed", "once"]);
  assert.equal(isOpen(db, first.conversationId, start), false);
  assert.equal(useFirst(), "invalid");
  assert.equal(useSecond(), "ok");
  assert.equal(closeConversation(db, first.conversationId, "again"), false);
  assert.equal(row(db, first.conversationId).close_reason, "once");
  assert.equal(closeConversation(db, "c_unknown", "once"), false);
  assert.equal(begin().fresh, true);
});

test("closing for a rule ends its conversations and grants and leaves other rules alone", t => {
  const { db, cfg, begin } = setup(t);
  const a1 = begin();
  const a2 = begin({ session: "session-2" });
  const b = begin({ ruleId: "r_rule-2", session: "session-3" });
  const useA = grantFor(db, cfg.home, a1.conversationId);
  const useLoose = grantFor(db, cfg.home, "c_relay-1");
  const useB = grantFor(db, cfg.home, b.conversationId, "r_rule-2");

  assert.equal(closeForRule(db, key.ruleId, "revoked"), 2);
  assert.equal(row(db, a1.conversationId).close_reason, "revoked");
  assert.equal(row(db, a2.conversationId).state, "closed");
  assert.equal(row(db, b.conversationId).state, "open");
  assert.equal(useA(), "invalid");
  assert.equal(useLoose(), "invalid");
  assert.equal(useB(), "ok");
  assert.equal(closeForRule(db, key.ruleId, "revoked"), 0);
});

test("history round trips through blobs and drops an entry whose blob is missing or altered", t => {
  const { db, home, begin } = setup(t);
  const { conversationId } = begin();
  const entries = [
    { role: "user", text: "Review src/app.ts. Token [redacted] was removed.\nSecond line with unicode: café \u{1F600}" },
    { role: "assistant", text: "Line 12 reads past the end of the buffer." },
    { role: "user", text: "And the tests?" },
  ] as const;
  for (const entry of entries) assert.equal(appendHistory(db, home, conversationId, entry), true);
  assert.deepEqual(readHistory(db, home, conversationId), entries);

  // The row holds references only.
  const refs = JSON.parse(row(db, conversationId).history) as { role: string; sha256: string }[];
  assert.deepEqual(refs, entries.map(e => ({ role: e.role, sha256: digest(Buffer.from(e.text, "utf8")) })));
  assert.ok(!row(db, conversationId).history.includes("buffer"));
  assert.equal(fs.statSync(path.join(home, "blobs", refs[0].sha256)).mode & 0o777, 0o600);

  fs.rmSync(path.join(home, "blobs", refs[1].sha256));
  assert.deepEqual(readHistory(db, home, conversationId), [entries[0], entries[2]]);
  fs.writeFileSync(path.join(home, "blobs", refs[2].sha256), "altered after the fact");
  assert.deepEqual(readHistory(db, home, conversationId), [entries[0]]);
  // The same text appended again repairs the altered blob.
  assert.equal(appendHistory(db, home, conversationId, entries[2]), true);
  assert.deepEqual(readHistory(db, home, conversationId), [entries[0], entries[2], entries[2]]);

  assert.deepEqual(readHistory(db, home, "c_unknown"), []);
  assert.equal(appendHistory(db, home, "c_unknown", entries[0]), false);
  assert.equal(appendHistory(db, home, conversationId, { role: "system", text: "x" } as unknown as typeof entries[0]), false);
  assert.equal(appendHistory(db, home, conversationId, { role: "user", text: 5 } as unknown as typeof entries[0]), false);

  // A closed conversation keeps its history readable but takes no more.
  assert.equal(closeConversation(db, conversationId, "done"), true);
  assert.equal(appendHistory(db, home, conversationId, entries[0]), false);
  assert.equal(readHistory(db, home, conversationId).length, 3);
});

test("malformed input, a broken clock and a failing database all refuse", t => {
  const { home, db, cfg, begin } = setup(t);
  const bad: Partial<ConversationKey>[] = [
    { kind: "chat" as ConversationKey["kind"] }, { ruleId: "" }, { ruleId: "has space" }, { repoId: "" }, { harness: "" },
    { session: "s".repeat(257) }, { session: 7 as unknown as string }, { harness: "h".repeat(92), session: "s".repeat(200) },
  ];
  for (const over of bad) assert.equal(beginTurn(db, cfg, { ...key, ...over }), "conversation_closed", JSON.stringify(over));
  assert.equal(beginTurn(db, cfg, null as unknown as ConversationKey), "conversation_closed");
  assert.equal(beginTurn(db, { ...cfg, now: () => Number.NaN }, key), "conversation_closed");
  assert.equal(beginTurn(db, { ...cfg, now: () => { throw new Error("no clock"); } }, key), "conversation_closed");
  assert.equal(beginTurn(db, { ...cfg, limits: { ...cfg.limits, turnsPerConversation: 0 } }, key), "conversation_closed");
  assert.equal(beginTurn(db, { ...cfg, limits: { ...cfg.limits, conversationMs: Number.NaN } }, key), "conversation_closed");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM v3_conversations").get() as { n: number }).n, 0);

  // The longest harness and session whose return audience still fits a grant.
  assert.equal(begin({ harness: "h".repeat(91), session: "s".repeat(200) }).fresh, true);

  // Another handle holds the write lock: no turn is counted and nothing is closed.
  const ticket = begin();
  const other = new DatabaseSync(path.join(home, "state.db"), { timeout: 25 });
  t.after(() => other.close());
  db.exec("BEGIN IMMEDIATE");
  assert.equal(beginTurn(other, cfg, key), "conversation_closed");
  assert.equal(closeConversation(other, ticket.conversationId, "x"), false);
  assert.equal(closeForRule(other, key.ruleId, "x"), -1);
  assert.equal(closeAllOpen(other, "x"), -1);
  assert.equal(appendHistory(other, home, ticket.conversationId, { role: "user", text: "x" }), false);
  db.exec("ROLLBACK");
  assert.deepEqual([row(db, ticket.conversationId).state, row(db, ticket.conversationId).turns], ["open", 1]);
  assert.deepEqual(beginTurn(other, cfg, key), { conversationId: ticket.conversationId, turn: 2, fresh: false });

  db.close();
  assert.equal(beginTurn(db, cfg, key), "conversation_closed");
  assert.equal(isOpen(db, ticket.conversationId, start), false);
  assert.equal(isOpen(other, ticket.conversationId, Number.NaN), false);
  assert.equal(closeConversation(db, ticket.conversationId, "x"), false);
  assert.equal(closeForRule(db, key.ruleId, "x"), -1);
  assert.equal(closeAllOpen(db, "x"), -1);
  assert.deepEqual(readHistory(db, home, ticket.conversationId), []);
});

test("a turn under way may finish when a later turn closed its conversation, and not when it was ended on purpose", t => {
  const { db, cfg, clock, begin } = setup(t);
  const first = begin();
  const startedAt = clock.now;
  assert.equal(turnMayFinish(db, first.conversationId, startedAt), true);
  // Past the expiry the turn that started before it may still finish. A turn that starts after it may not.
  clock.now = start + cfg.limits.conversationMs;
  assert.equal(turnMayFinish(db, first.conversationId, startedAt), true);
  assert.equal(turnMayFinish(db, first.conversationId, clock.now), false);
  // Another turn from the same session closes the expired conversation. The turn under way may still finish.
  const second = begin();
  assert.notEqual(second.conversationId, first.conversationId);
  assert.equal(row(db, first.conversationId).close_reason, "expired");
  assert.equal(turnMayFinish(db, first.conversationId, startedAt), true);
  // A new rule for the session closes the open one too, and a turn under way under the old rule may finish.
  const third = begin({ ruleId: "r_rule-2" });
  assert.equal(row(db, second.conversationId).close_reason, "rule_changed");
  assert.equal(turnMayFinish(db, second.conversationId, clock.now), true);
  // Ended on purpose: the turn ends.
  assert.equal(closeConversation(db, third.conversationId, "once"), true);
  assert.equal(turnMayFinish(db, third.conversationId, clock.now), false);
  const fourth = begin({ session: "session-2" });
  assert.equal(closeAllOpen(db, "restart"), 1);
  assert.equal(turnMayFinish(db, fourth.conversationId, clock.now), false);
  assert.equal(turnMayFinish(db, "c_missing", clock.now), false);
  assert.equal(turnMayFinish(db, first.conversationId, Number.NaN), false);
});
