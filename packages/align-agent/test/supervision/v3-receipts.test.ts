import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { DEFAULT_LIMITS } from "../../src/supervision/v3/config.ts";
import { appendHistory, beginTurn, closeConversation } from "../../src/supervision/v3/conversations.ts";
import type { TurnTicket } from "../../src/supervision/v3/conversations.ts";
import { listTransfers, pruneTransferBlobs, recordTransfer, storeExactBlob, summarizeTransfers, TRANSFER_KEEP_MS, transferBytes,
  updateTransferOutcome } from "../../src/supervision/v3/receipts.ts";
import { sweepRetention } from "../../src/supervision/v3/runtime.ts";
import { pruneSnapshotCache } from "../../src/supervision/v3/snapshot.ts";
import type { TransferInput } from "../../src/supervision/v3/receipts.ts";
import { openV3Store, putBlob, v3Tx } from "../../src/supervision/v3/store.ts";
import type { V3Config } from "../../src/supervision/v3/types.ts";

const start = 1_700_000_000_000;
const dayMs = 24 * 60 * 60_000;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const emptyDigest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const base: TransferInput = {
  grantId: "g_0123456789abcdef0123456789abcdef", ruleId: "r_rule-1", conversationId: "c_conv-1", turn: 1, step: 0,
  direction: "to_provider", destination: "api.openai.com/v1/responses", account: "dedicated Align key", model: "test-model",
  redactions: 2, outcome: "sent",
};

function setup(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "v3-"));
  const db = openV3Store(home);
  t.after(() => {
    try { db.close(); } catch { /* A test may have closed it. */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const blob = (sha256: string) => path.join(home, "blobs", sha256);
  /** Set a stored blob's file time, as if it was written at `at` on the test's clock. */
  const age = (sha256: string, at: number) => { fs.utimesSync(blob(sha256), new Date(at), new Date(at)); };
  // The bytes are stored when the transfer is recorded, at the same time on the test's clock.
  const record = (over: Partial<TransferInput>, text: string, now = start) => {
    const id = recordTransfer(db, home, { ...base, ...over }, Buffer.from(text, "utf8"), now);
    if (text.length > 0) age(digest(Buffer.from(text, "utf8")), now);
    return id;
  };
  return { home, db, record, blob, age };
}

test("a transfer is recorded with its exact bytes and read back unchanged", t => {
  const { home, db, blob } = setup(t);
  const bytes = Buffer.concat([Buffer.from("{\"input\":\"café \u{1F600}\"}\n", "utf8"), Buffer.from([0, 255, 10, 13])]);
  const id = recordTransfer(db, home, { ...base, inputTokens: 120, outputTokens: 45, costMicros: 690 }, bytes, start);
  assert.equal(id, 1);
  const rows = listTransfers(db);
  assert.deepEqual(rows, [{
    id: 1, ts: start, grantId: base.grantId, ruleId: "r_rule-1", conversationId: "c_conv-1", turn: 1, step: 0,
    direction: "to_provider", destination: "api.openai.com/v1/responses", account: "dedicated Align key", model: "test-model",
    bytes: bytes.length, sha256: digest(bytes), redactions: 2, outcome: "sent", inputTokens: 120, outputTokens: 45,
    costMicros: 690,
  }]);
  const stored = transferBytes(home, rows[0].sha256);
  assert.ok(stored);
  assert.equal(stored.equals(bytes), true);
  assert.equal(fs.statSync(blob(rows[0].sha256)).mode & 0o777, 0o600);

  // Optional fields stay empty, and the same bytes recorded twice share one blob.
  const second = recordTransfer(db, home, { ...base, direction: "to_harness", destination: "harness:antigravity",
    account: undefined, model: undefined, redactions: 0, outcome: "unknown" }, bytes, start + 1);
  assert.equal(second, 2);
  const [newest] = listTransfers(db);
  assert.deepEqual(
    [newest.id, newest.account, newest.model, newest.inputTokens, newest.outputTokens, newest.costMicros, newest.sha256],
    [2, null, null, null, null, null, digest(bytes)]);
  assert.deepEqual(fs.readdirSync(path.join(home, "blobs")), [digest(bytes)]);

  // Bytes that no longer hash to their name are not returned as evidence.
  fs.writeFileSync(blob(digest(bytes)), "altered");
  assert.equal(transferBytes(home, digest(bytes)), null);
  assert.equal(transferBytes(home, "f".repeat(64)), null);
  assert.equal(transferBytes(home, "../state.db"), null);
  // Recording the bytes again replaces the altered file.
  assert.equal(recordTransfer(db, home, base, bytes, start + 2), 3);
  assert.equal(transferBytes(home, digest(bytes))?.equals(bytes), true);
});

test("a refused transfer keeps the prepared bytes unless there were none", t => {
  const { home, db, record } = setup(t);
  const prepared = Buffer.from("prepared but never sent");
  assert.equal(record({ outcome: "refused" }, "prepared but never sent"), 1);
  assert.equal(transferBytes(home, digest(prepared))?.equals(prepared), true);

  assert.equal(record({ outcome: "refused" }, ""), 2);
  const [empty] = listTransfers(db);
  assert.deepEqual([empty.bytes, empty.sha256, empty.outcome], [0, emptyDigest, "refused"]);
  assert.equal(transferBytes(home, emptyDigest), null);
  assert.deepEqual(fs.readdirSync(path.join(home, "blobs")), [digest(prepared)]);
});

test("the outcome is updated in place and unknown fields keep their values", t => {
  const { db, record } = setup(t);
  const id = record({ outcome: "unknown", costMicros: 900 }, "body");
  assert.equal(updateTransferOutcome(db, id, { outcome: "sent", inputTokens: 100, outputTokens: 20, costMicros: 400 }), true);
  let [row] = listTransfers(db);
  assert.deepEqual([row.outcome, row.inputTokens, row.outputTokens, row.costMicros], ["sent", 100, 20, 400]);
  assert.equal(updateTransferOutcome(db, id, { outcome: "discarded" }), true);
  [row] = listTransfers(db);
  assert.deepEqual([row.outcome, row.inputTokens, row.outputTokens, row.costMicros], ["discarded", 100, 20, 400]);
  assert.equal(updateTransferOutcome(db, id, { outcome: "sent", costMicros: 0 }), true);
  assert.equal(listTransfers(db)[0].costMicros, 0);

  assert.equal(updateTransferOutcome(db, 99, { outcome: "sent" }), false);
  assert.equal(updateTransferOutcome(db, 0, { outcome: "sent" }), false);
  assert.equal(updateTransferOutcome(db, id, { outcome: "lost" as TransferInput["outcome"] }), false);
  assert.equal(updateTransferOutcome(db, id, { outcome: "sent", costMicros: -1 }), false);
  assert.equal(updateTransferOutcome(db, id, { outcome: "sent", inputTokens: 1.5 }), false);
  assert.equal(updateTransferOutcome(db, id, null as unknown as { outcome: "sent" }), false);
  assert.equal(listTransfers(db)[0].outcome, "sent");
  assert.equal(listTransfers(db).length, 1);
});

test("transfers list newest first and filter by conversation, time and direction", t => {
  const { db, record } = setup(t);
  record({ conversationId: "c_a", direction: "to_provider" }, "one", start);
  record({ conversationId: "c_a", direction: "to_harness" }, "two", start + 10);
  record({ conversationId: "c_b", direction: "to_provider" }, "three", start + 20);
  record({ conversationId: "c_b", direction: "to_relay" }, "four", start + 30);
  record({ conversationId: "c_a", direction: "from_relay" }, "five", start + 40);

  assert.deepEqual(listTransfers(db).map(r => r.id), [5, 4, 3, 2, 1]);
  assert.deepEqual(listTransfers(db, {}).map(r => r.id), [5, 4, 3, 2, 1]);
  assert.deepEqual(listTransfers(db, { conversationId: "c_a" }).map(r => r.id), [5, 2, 1]);
  assert.deepEqual(listTransfers(db, { sinceTs: start + 20 }).map(r => r.id), [5, 4, 3]);
  assert.deepEqual(listTransfers(db, { direction: "to_provider" }).map(r => r.id), [3, 1]);
  const narrow = { conversationId: "c_a", sinceTs: start + 10, direction: "to_harness" } as const;
  assert.deepEqual(listTransfers(db, narrow).map(r => r.id), [2]);
  assert.deepEqual(listTransfers(db, { conversationId: "c_none" }), []);
  assert.deepEqual(listTransfers(db, { limit: 2 }).map(r => r.id), [5, 4]);
  assert.deepEqual(listTransfers(db, { limit: 0 }), []);

  // A filter that cannot be read is an error, never an empty ledger.
  assert.throws(() => listTransfers(db, { direction: "sideways" as TransferInput["direction"] }), TypeError);
  assert.throws(() => listTransfers(db, { sinceTs: Number.NaN }), TypeError);
  assert.throws(() => listTransfers(db, { limit: -1 }), TypeError);
  assert.throws(() => listTransfers(db, { conversationId: 5 as unknown as string }), TypeError);
  assert.throws(() => summarizeTransfers(db, { sinceTs: "yesterday" as unknown as number }), TypeError);
});

test("the list limit defaults to 100 and stops at 1000", t => {
  const { home, db } = setup(t);
  const bytes = Buffer.from("same body every time");
  // One caller transaction around many records, which also shows a record can join a transaction.
  assert.equal(v3Tx(db, () => {
    for (let i = 0; i < 1_005; i++) recordTransfer(db, home, { ...base, turn: i }, bytes, start + i);
    return true;
  }, false), true);
  assert.equal(listTransfers(db).length, 100);
  assert.equal(listTransfers(db)[0].id, 1_005);
  assert.equal(listTransfers(db, { limit: 1_000 }).length, 1_000);
  assert.equal(listTransfers(db, { limit: 5_000 }).length, 1_000);
  assert.equal(listTransfers(db, { limit: 5_000 }).at(-1)?.id, 6);
  assert.equal(summarizeTransfers(db).transfers, 1_005);
});

test("the summary totals transfers, bytes, redactions and cost, and counts by outcome", t => {
  const { db, record } = setup(t);
  assert.deepEqual(summarizeTransfers(db), { transfers: 0, bytes: 0, redactions: 0, costMicros: 0, byOutcome: {} });
  record({ conversationId: "c_a", outcome: "sent", redactions: 3, costMicros: 500 }, "12345", start);
  record({ conversationId: "c_a", outcome: "sent", redactions: 0, costMicros: 250 }, "1234567", start + 10);
  record({ conversationId: "c_a", outcome: "refused", redactions: 1 }, "123", start + 20);
  record({ conversationId: "c_b", outcome: "unknown", redactions: 4, costMicros: 900 }, "1234567890", start + 30);
  record({ conversationId: "c_b", outcome: "discarded", redactions: 0 }, "1", start + 40);

  assert.deepEqual(summarizeTransfers(db), { transfers: 5, bytes: 26, redactions: 8, costMicros: 1_650,
    byOutcome: { sent: 2, refused: 1, unknown: 1, discarded: 1 } });
  assert.deepEqual(summarizeTransfers(db, { conversationId: "c_a" }), { transfers: 3, bytes: 15, redactions: 4, costMicros: 750,
    byOutcome: { sent: 2, refused: 1 } });
  assert.deepEqual(summarizeTransfers(db, { sinceTs: start + 20 }), { transfers: 3, bytes: 14, redactions: 5, costMicros: 900,
    byOutcome: { refused: 1, unknown: 1, discarded: 1 } });
  assert.deepEqual(summarizeTransfers(db, { conversationId: "c_b", sinceTs: start + 40 }),
    { transfers: 1, bytes: 1, redactions: 0, costMicros: 0, byOutcome: { discarded: 1 } });
  assert.deepEqual(summarizeTransfers(db, { conversationId: "c_none" }),
    { transfers: 0, bytes: 0, redactions: 0, costMicros: 0, byOutcome: {} });
});

test("pruning removes only old blobs that no newer transfer references, and keeps every row", t => {
  const { home, db, record, blob } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const week = 7 * dayMs;
  const now = start + 10 * dayMs;
  record({}, "old and unreferenced", start);
  record({ outcome: "refused" }, "old refused", start + 1);
  record({}, "shared with a newer transfer", start);
  record({}, "shared with a newer transfer", now - 1_000);
  record({}, "exactly at the cutoff", now - week);
  record({}, "one millisecond older than the cutoff", now - week - 1);
  record({}, "new", now - 1_000);
  assert.equal(fs.readdirSync(path.join(home, "blobs")).length, 6);

  assert.equal(pruneTransferBlobs(db, home, week, now), 3);
  assert.equal(transferBytes(home, sha("old and unreferenced")), null);
  assert.equal(transferBytes(home, sha("old refused")), null);
  assert.equal(transferBytes(home, sha("one millisecond older than the cutoff")), null);
  assert.equal(transferBytes(home, sha("shared with a newer transfer"))?.toString(), "shared with a newer transfer");
  assert.equal(transferBytes(home, sha("exactly at the cutoff"))?.toString(), "exactly at the cutoff");
  assert.equal(transferBytes(home, sha("new"))?.toString(), "new");
  assert.equal(listTransfers(db).length, 7);
  assert.equal(listTransfers(db).at(-1)?.sha256, sha("old and unreferenced"));
  assert.equal(pruneTransferBlobs(db, home, week, now), 0);

  // Later, everything has aged out.
  assert.equal(pruneTransferBlobs(db, home, week, now + week + 1), 3);
  assert.deepEqual(fs.readdirSync(path.join(home, "blobs")), []);
  assert.equal(listTransfers(db).length, 7);
  assert.equal(fs.existsSync(blob(sha("new"))), false);

  for (const [older, at] of [[-1, now], [Number.NaN, now], [week, Number.NaN], [1.5, now]]) {
    assert.equal(pruneTransferBlobs(db, home, older, at), 0);
  }
});

test("pruning leaves content that an open conversation or an applied change still needs", t => {
  const { home, db, record, age } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const clock = { now: start };
  const cfg: V3Config = {
    home,
    destination: {
      provider: "openai", host: "api.openai.com", path: "/v1/responses", account: "test", model: "test-model", retention: "none",
    },
    limits: { ...DEFAULT_LIMITS }, prices: { inputPicoPerToken: 1, outputPicoPerToken: 1, assumed: false }, now: () => clock.now,
  };
  const ticket = beginTurn(db, cfg,
    { ruleId: "r_rule-1", repoId: "repo-1", harness: "antigravity", session: "s-1", kind: "review" }) as TurnTicket;
  // The answer returned to the harness is both a transfer and a history entry: one blob, two references.
  record({ direction: "to_harness", conversationId: ticket.conversationId }, "the answer", start);
  assert.equal(appendHistory(db, home, ticket.conversationId, { role: "assistant", text: "the answer" }), true);
  age(sha("the answer"), start);
  record({}, "only a transfer", start);

  assert.equal(pruneTransferBlobs(db, home, 1_000, start + 5_000), 1);
  assert.equal(transferBytes(home, sha("the answer"))?.toString(), "the answer");
  assert.equal(transferBytes(home, sha("only a transfer")), null);

  // The reverse patch of a change that can still be undone stays, even when a transfer carried the same bytes.
  record({}, "reverse patch", start);
  db.prepare(`INSERT INTO v3_undo(id, repo_root, conversation_id, created_at, files, reverse_blob, state)
    VALUES ('u_1', '/repo', ?, ?, '[]', ?, 'applied')`).run(ticket.conversationId, start, sha("reverse patch"));
  assert.equal(pruneTransferBlobs(db, home, 1_000, start + 5_000), 0);
  assert.equal(transferBytes(home, sha("reverse patch"))?.toString(), "reverse patch");
  db.prepare("UPDATE v3_undo SET state = 'undone' WHERE id = 'u_1'").run();
  assert.equal(pruneTransferBlobs(db, home, 1_000, start + 5_000), 1);
  assert.equal(transferBytes(home, sha("reverse patch")), null);

  // While another handle holds the write lock nothing is removed.
  assert.equal(closeConversation(db, ticket.conversationId, "done"), true);
  const other = new DatabaseSync(path.join(home, "state.db"), { timeout: 25 });
  t.after(() => other.close());
  db.exec("BEGIN IMMEDIATE");
  assert.equal(pruneTransferBlobs(other, home, 1_000, start + 5_000), 0);
  db.exec("ROLLBACK");
  assert.equal(transferBytes(home, sha("the answer"))?.toString(), "the answer");
  assert.equal(pruneTransferBlobs(other, home, 1_000, start + 5_000), 1);
  assert.equal(transferBytes(home, sha("the answer")), null);
});

test("a transfer that cannot be recorded throws and leaves no row", t => {
  const { home, db } = setup(t);
  const bytes = Buffer.from("body");
  const bad: Partial<TransferInput>[] = [
    { grantId: "" }, { ruleId: "has space" }, { conversationId: "c".repeat(129) }, { turn: -1 }, { step: 1.5 },
    { direction: "sideways" as TransferInput["direction"] }, { destination: "" }, { destination: "d".repeat(301) },
    { account: 5 as unknown as string }, { model: "m".repeat(301) }, { redactions: -1 },
    { outcome: "lost" as TransferInput["outcome"] }, { inputTokens: -1 }, { outputTokens: 1.5 }, { costMicros: Number.NaN },
    { costMicros: Number.POSITIVE_INFINITY },
  ];
  for (const over of bad) {
    assert.throws(() => recordTransfer(db, home, { ...base, ...over }, bytes, start), /could not be recorded/,
      JSON.stringify(over));
  }
  assert.throws(() => recordTransfer(db, home, base, "body" as unknown as Buffer, start), /could not be recorded/);
  assert.throws(() => recordTransfer(db, home, base, bytes, Number.NaN), /could not be recorded/);
  assert.throws(() => recordTransfer(db, home, null as unknown as TransferInput, bytes, start), /could not be recorded/);
  assert.throws(() => recordTransfer(db, "", base, bytes, start), /could not be recorded/);
  assert.deepEqual(listTransfers(db), []);

  // The bytes cannot be stored: no row either.
  const blocked = fs.mkdtempSync(path.join(os.tmpdir(), "v3-"));
  t.after(() => fs.rmSync(blocked, { recursive: true, force: true }));
  fs.writeFileSync(path.join(blocked, "blobs"), "a file where the blob directory should be");
  assert.throws(() => recordTransfer(db, blocked, base, bytes, start), /could not be recorded/);
  assert.deepEqual(listTransfers(db), []);

  assert.equal(recordTransfer(db, home, base, bytes, start), 1);
  db.close();
  assert.throws(() => recordTransfer(db, home, base, bytes, start), /could not be recorded/);
  assert.equal(updateTransferOutcome(db, 1, { outcome: "sent" }), false);
  assert.throws(() => listTransfers(db));
  assert.throws(() => summarizeTransfers(db));
  assert.equal(pruneTransferBlobs(db, home, 0, start + 1), 0);
  assert.equal(transferBytes(home, digest(bytes))?.equals(bytes), true);
});

test("pruning covers a request between people that was drafted and never sent, and one that arrived", t => {
  const { home, db, record, blob, age } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const week = 7 * dayMs;
  const now = start + 10 * dayMs;
  const keep = (text: string, at: number): string => {
    assert.ok(storeExactBlob(home, sha(text), Buffer.from(text, "utf8")));
    age(sha(text), at);
    return sha(text);
  };
  const out = db.prepare(`INSERT INTO v3_outbox (id, workspace, recipient, action, summary, sha256, byte_length, state, created_at, updated_at)
    VALUES (?, 'ws', 'u_bo', 'message', '', ?, ?, ?, ?, ?)`);
  const inn = db.prepare(`INSERT INTO v3_inbox (id, workspace, sender, action, summary, sha256, byte_length, received_at, state)
    VALUES (?, 'ws', 'u_ann', 'message', '', ?, ?, ?, 'received')`);
  // Declined long ago: its text never left, so no transfer names it.
  out.run("o_old", keep("drafted, declined, never sent", start), 29, "denied", start, start);
  // Still waiting for the other person: created long ago in this synthetic clock, touched recently.
  out.run("o_live", keep("still waiting", start), 13, "pending_consent", start, now - 1_000);
  inn.run("i_old", keep("arrived long ago", start), 16, start);
  inn.run("i_new", keep("arrived today", now - 1_000), 13, now - 1_000);
  // The same text as an old transfer, drafted again today: the draft keeps it.
  record({}, "sent long ago, drafted again", start);
  out.run("o_again", sha("sent long ago, drafted again"), 28, "pending_consent", now - 500, now - 500);

  assert.equal(pruneTransferBlobs(db, home, week, now), 2);
  assert.equal(fs.existsSync(blob(sha("drafted, declined, never sent"))), false);
  assert.equal(fs.existsSync(blob(sha("arrived long ago"))), false);
  for (const text of ["still waiting", "arrived today", "sent long ago, drafted again"]) {
    assert.equal(transferBytes(home, sha(text))?.toString(), text);
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM v3_outbox").get() as { n: number }).n, 3, "the rows stay");
});

test("the snapshot cache of a repository nobody asked about is removed, and a recent one is kept", t => {
  const { home } = setup(t);
  const cache = path.join(home, "cache");
  const now = Date.now();
  const make = (rel: string, ageMs: number): string => {
    const dir = path.join(cache, rel);
    fs.mkdirSync(path.join(dir, "ab"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ab", "object"), "x");
    const at = new Date(now - ageMs);
    for (const each of [path.join(dir, "ab", "object"), path.join(dir, "ab"), dir]) fs.utimesSync(each, at, at);
    return dir;
  };
  const stale = make("objects/repo-old", 40 * dayMs);
  const recent = make("objects/repo-new", 2 * dayMs);
  // An old folder with one recently written fan-out folder is in use.
  const touched = make("objects/repo-touched", 40 * dayMs);
  fs.utimesSync(path.join(touched, "ab"), new Date(now), new Date(now));
  const crashed = make("index-crashed", 2 * dayMs);
  const running = make("index-running", 60_000);

  assert.equal(pruneSnapshotCache(cache, TRANSFER_KEEP_MS, now), 2);
  assert.deepEqual([stale, recent, touched, crashed, running].map(dir => fs.existsSync(dir)), [false, true, true, false, true]);
  assert.equal(pruneSnapshotCache(path.join(home, "no-such-cache"), TRANSFER_KEEP_MS, now), 0);
  assert.equal(pruneSnapshotCache("relative", TRANSFER_KEEP_MS, now), 0);
  assert.equal(pruneSnapshotCache(cache, 0, now), 0);
});

test("one sweep applies every retention period and keeps the record", t => {
  const { home, db, record, blob } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const now = start + 60 * dayMs;
  record({}, "sent 31 days ago", now - 31 * dayMs);
  record({}, "sent 29 days ago", now - 29 * dayMs);
  db.prepare(`INSERT INTO v3_undo (id, conversation_id, repo_root, files, reverse_blob, state, created_at)
    VALUES ('u_old', 'c_1', '/nowhere', '[]', ?, 'applied', ?), ('u_new', 'c_1', '/nowhere', '[]', ?, 'applied', ?)`)
    .run(sha("a"), now - 8 * dayMs, sha("b"), now - 6 * dayMs);
  for (const id of ["u_old", "u_new"]) fs.mkdirSync(path.join(home, "undo", id), { recursive: true });

  const cfg = { home, now: () => now } as V3Config;
  assert.deepEqual(sweepRetention({ cfg, db }), { blobs: 1, undo: 1, cache: 0 });
  assert.equal(fs.existsSync(blob(sha("sent 31 days ago"))), false);
  assert.equal(transferBytes(home, sha("sent 29 days ago"))?.toString(), "sent 29 days ago");
  assert.deepEqual(fs.readdirSync(path.join(home, "undo")), ["u_new"]);
  assert.equal(listTransfers(db).length, 2, "what was sent is still on the record");
  assert.deepEqual(sweepRetention({ cfg, db }), { blobs: 0, undo: 0, cache: 0 });
});

test("pruneTransferBlobs survives corrupt history rows and sweeps old closed-conversation and orphaned blobs on disk", t => {
  const { home, db, record, blob } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const now = Date.now();
  const week = 7 * dayMs;
  const oldTime = new Date(now - 10 * dayMs);

  // Insert one open conversation with corrupt JSON history and one with valid JSON history.
  db.prepare(`INSERT INTO v3_conversations (id, rule_id, repo_id, harness, session, kind, opened_at, expires_at, last_at, turns, max_turns, state, history)
    VALUES ('c_bad', 'r_1', 'repo', 'h', 's1', 'review', ?, ?, ?, 0, 5, 'open', '{not-json'),
           ('c_good', 'r_1', 'repo', 'h', 's2', 'review', ?, ?, ?, 0, 5, 'open', ?)`).run(
    now, now + week, now,
    now, now + week, now, JSON.stringify([{ role: "user", sha256: sha("open-keep") }]),
  );
  putBlob(home, sha("open-keep"), Buffer.from("open-keep"));
  fs.utimesSync(blob(sha("open-keep")), oldTime, oldTime);

  // Old transfer blob, old orphan blob (e.g. closed conversation history or crash residue), recent orphan, and non-sha file.
  record({}, "old-transfer", now - 10 * dayMs);
  putBlob(home, sha("old-orphan"), Buffer.from("old-orphan"));
  fs.utimesSync(blob(sha("old-orphan")), oldTime, oldTime);
  putBlob(home, sha("fresh-orphan"), Buffer.from("fresh-orphan"));
  fs.writeFileSync(path.join(home, "blobs", "not-a-hash.txt"), "keep");

  assert.equal(pruneTransferBlobs(db, home, week, now), 2);
  assert.equal(fs.existsSync(blob(sha("old-transfer"))), false);
  assert.equal(fs.existsSync(blob(sha("old-orphan"))), false);
  assert.equal(fs.existsSync(blob(sha("open-keep"))), true, "valid open conversation blob kept despite sibling corrupt row");
  assert.equal(fs.existsSync(blob(sha("fresh-orphan"))), true, "recent orphan kept");
  assert.equal(fs.existsSync(path.join(home, "blobs", "not-a-hash.txt")), true, "non-sha256 files untouched");

  // putBlob is atomic (leaves no .tmp-* files) and idempotent on EEXIST, and rejects invalid hashes.
  const h = sha("atomic-content");
  putBlob(home, h, Buffer.from("atomic-content"));
  putBlob(home, h, Buffer.from("atomic-content"));
  assert.equal(fs.readdirSync(path.join(home, "blobs")).some(n => n.startsWith(".tmp-")), false);
  assert.throws(() => putBlob(home, "../escape", Buffer.from("x")));
});

test("pruneSnapshotCache validates now and recurses into nested pack/fanout subdirectories", t => {
  const { home } = setup(t);
  const cache = path.join(home, "cache");
  const now = Date.now();
  const repoDir = path.join(cache, "objects", "repo-packed");
  const packDir = path.join(repoDir, "pack");
  fs.mkdirSync(packDir, { recursive: true });
  const packFile = path.join(packDir, "pack-1234.pack");
  fs.writeFileSync(packFile, "pack");
  const old = new Date(now - 40 * dayMs);
  // Make the repoDir and packDir old, but keep the nested file inside pack/ fresh.
  fs.utimesSync(repoDir, old, old);
  fs.utimesSync(packDir, old, old);
  fs.utimesSync(packFile, new Date(now), new Date(now));

  assert.equal(pruneSnapshotCache(cache, TRANSFER_KEEP_MS, Number.NaN), 0);
  assert.equal(pruneSnapshotCache(cache, TRANSFER_KEEP_MS, -1), 0);
  assert.equal(pruneSnapshotCache(cache, TRANSFER_KEEP_MS, now), 0, "fresh nested pack file keeps cache alive");
  assert.equal(fs.existsSync(repoDir), true);

  fs.utimesSync(packFile, old, old);
  fs.utimesSync(packDir, old, old);
  fs.utimesSync(repoDir, old, old);
  assert.equal(pruneSnapshotCache(cache, TRANSFER_KEEP_MS, now), 1, "once nested file ages out, cache is pruned");
  assert.equal(fs.existsSync(repoDir), false);
});

test("the history of a closed conversation is removed once its last turn is past the cutoff", t => {
  const { home, db, blob, age } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const clock = { now: start };
  const cfg: V3Config = {
    home,
    destination: {
      provider: "openai", host: "api.openai.com", path: "/v1/responses", account: "test", model: "test-model", retention: "none",
    },
    limits: { ...DEFAULT_LIMITS }, prices: { inputPicoPerToken: 1, outputPicoPerToken: 1, assumed: false }, now: () => clock.now,
  };
  const key = { ruleId: "r_rule-1", repoId: "repo-1", harness: "antigravity", session: "s-1", kind: "review" } as const;
  const ticket = beginTurn(db, cfg, key) as TurnTicket;
  // The question as remembered is the prompt and a note. No transfer carries exactly these bytes.
  const question = "Please review my private plan.\n\n[1 files came with this message.]";
  assert.equal(appendHistory(db, home, ticket.conversationId, { role: "user", text: question }), true);
  age(sha(question), start);
  const week = 7 * dayMs;

  // Open: kept, however old.
  assert.equal(pruneTransferBlobs(db, home, week, start + 10 * dayMs), 0);
  assert.equal(fs.existsSync(blob(sha(question))), true);
  // Closed, but its last turn is newer than the cutoff: kept.
  assert.equal(closeConversation(db, ticket.conversationId, "restart"), true);
  assert.equal(pruneTransferBlobs(db, home, week, start + week), 0);
  assert.equal(fs.existsSync(blob(sha(question))), true);
  // Closed and older than the cutoff: removed, and the row stays.
  assert.equal(pruneTransferBlobs(db, home, week, start + week + 1), 1);
  assert.equal(fs.existsSync(blob(sha(question))), false);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM v3_conversations").get() as { n: number }).n, 1);

  // The same text still in use by an open conversation stays.
  const later = { ...key, session: "s-2" };
  clock.now = start + 20 * dayMs;
  const open = beginTurn(db, cfg, later) as TurnTicket;
  assert.equal(appendHistory(db, home, open.conversationId, { role: "user", text: question }), true);
  assert.equal(pruneTransferBlobs(db, home, week, start + 40 * dayMs), 0);
  assert.equal(fs.existsSync(blob(sha(question))), true);
});

test("stored bytes that no record names are removed once they are older than the cutoff", t => {
  const { home, db, record, blob, age: ageAt } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const week = 7 * dayMs;
  const now = Date.now();
  const age = (text: string, ms: number) => { ageAt(sha(text), now - ms); };

  // A write that failed after its bytes were stored: the row rolled back and the bytes stayed.
  db.exec("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON v3_transfers BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => record({ outcome: "unknown" }, "the row was never written", now), /could not be recorded/);
  db.exec("DROP TRIGGER fail_insert");
  assert.deepEqual(listTransfers(db), []);
  assert.equal(fs.existsSync(blob(sha("the row was never written"))), true);
  assert.ok(storeExactBlob(home, sha("written moments ago"), Buffer.from("written moments ago", "utf8")));
  record({}, "named by a recent transfer", now - 1_000);

  // Fresh bytes nobody names yet may be about to be named: kept.
  assert.equal(pruneTransferBlobs(db, home, week, now), 0);
  age("the row was never written", week + 60_000);
  age("named by a recent transfer", week + 60_000);
  assert.equal(pruneTransferBlobs(db, home, week, now), 1);
  assert.equal(fs.existsSync(blob(sha("the row was never written"))), false);
  assert.equal(transferBytes(home, sha("written moments ago"))?.toString(), "written moments ago");
  assert.equal(transferBytes(home, sha("named by a recent transfer"))?.toString(), "named by a recent transfer");

  // Storing the same bytes again counts as new, so bytes about to be named again are not taken away.
  age("written moments ago", week + 60_000);
  assert.ok(storeExactBlob(home, sha("written moments ago"), Buffer.from("written moments ago", "utf8")));
  assert.equal(pruneTransferBlobs(db, home, week, now), 0);
  assert.equal(transferBytes(home, sha("written moments ago"))?.toString(), "written moments ago");
});

test("bytes stored again after the cutoff stay, though only an old record names them", t => {
  const { home, db, record, blob } = setup(t);
  const sha = (text: string) => digest(Buffer.from(text, "utf8"));
  const week = 7 * dayMs;
  const now = Date.now();
  const text = "the same request, written again";
  record({}, text, now - week - 60_000);
  // A new request with the same bytes stores them first and writes its row later, outside the write lock.
  assert.ok(storeExactBlob(home, sha(text), Buffer.from(text, "utf8")));
  assert.equal(pruneTransferBlobs(db, home, week, now), 0);
  assert.equal(transferBytes(home, sha(text))?.toString(), text);

  // Not stored again: removed, and the row stays.
  fs.utimesSync(blob(sha(text)), new Date(now - week - 60_000), new Date(now - week - 60_000));
  assert.equal(pruneTransferBlobs(db, home, week, now), 1);
  assert.equal(fs.existsSync(blob(sha(text))), false);
  assert.equal(listTransfers(db).length, 1);
});
