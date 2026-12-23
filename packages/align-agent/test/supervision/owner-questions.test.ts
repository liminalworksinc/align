// A question to the goal's owner (LIM-2505) in the supervisor's ledger: it survives everything that closes a worker's own
// escalations, only the workspace's answer resolves it, and that answer reaches the session once. All data is SYNTHETIC.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { detectorConfig, waitingForInput } from "../../src/supervision/engine/detectors.ts";
import { answerDelivery, ANSWER_TTL_MS, closeOwnerQuestion, control, handOverAnswer, openEscalation, openOwnerQuestion, resolveOpenEscalations, steer } from "../../src/supervision/engine/mailbox.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { askSupervisor } from "../../src/supervision/question-client.ts";
import { daemon, hook, put, request, tmpDb, tmpHome, T0 } from "./helpers.ts";

const HOUR = 3_600_000;
const Q = "aq_" + "a".repeat(24);
const question = (over: Partial<Parameters<typeof openOwnerQuestion>[1]> = {}) =>
  ({ question_id: Q, session_id: "s1", question: 'Must not "Drop the old ledger cluster before the cutover."', expires_at: Date.now() + 72 * HOUR, ...over });
const answer = (over: Partial<Parameters<typeof handOverAnswer>[1]> = {}) =>
  ({ question_id: Q, directive_id: "dir_1", action: "continue" as const, owner: "Dana Lee", goal_title: "Ship the v2 onboarding flow", body: "The owner has seen the question. Carry on under this goal.", ...over });
const HEADING = /^\[Align workspace: answer from Dana Lee, who owns goal "Ship the v2 onboarding flow", id m_[0-9a-f]{16}\]\n/;
const esc = (db: Db, kind: string) => db.prepare("SELECT * FROM escalations WHERE kind = ?").get(kind) as Record<string, any>;
const status = (db: Db, id = "s1") => (db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(id) as { status: string }).status;
const checkin = async (db: Db, now = Date.now()) =>
  JSON.parse((await callTool({ db, home: null, mcp_session_id: null, now }, "align_checkin", { session_id: "s1" }, "worker")).content[0].text);
const refusedWith = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

/** A supervisor on its private socket, as `align supervise up --steering` runs it. */
async function supervisor(t: TestContext, steering = true) {
  const home = fs.mkdtempSync("/tmp/align-questions-");
  const local = path.join(home, ".align-local");
  const d = await startDaemon({ home: local, env: { ...process.env, HOME: home }, workers: false, privateSocket: true, steering, wake: null });
  t.after(async () => {
    await d.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const post = (route: string, body: unknown): Promise<any> =>
    new Promise((resolve, reject) => {
      const req = http.request({ socketPath: d.socketPath!, path: route, method: "POST", headers: { "content-type": "application/json", "x-align-steering": "1" } }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve(JSON.parse(raw)));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  return { db: d.ctx.db, socket: d.socketPath!, post };
}

for (const mode of ["a hook the supervisor decides", "a hook it only observes"])
  test(`a tool that completes without a call id answers the clarification and leaves the owner's question open (${mode})`, async (t) => {
    let db: Db;
    let send: (event: string, body: Record<string, unknown>) => Promise<unknown>;
    if (mode.includes("observes")) {
      const s = await supervisor(t);
      db = s.db;
      send = (event, body) => s.post(`/hook/claude/${event}`, body);
    } else {
      const d = await daemon();
      t.after(() => d.close());
      db = d.ctx.db;
      send = (event, body) => hook(d.port, "claude", event, body);
    }
    const ask = { session_id: "s1", cwd: "/synthetic/repo", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which DB?" }] } };
    await send("SessionStart", { session_id: "s1", cwd: "/synthetic/repo", source: "startup" });
    openOwnerQuestion(db, question());
    await send("PreToolUse", ask);
    assert.deepEqual([esc(db, "clarification").status, esc(db, "owner_question").status, status(db)], ["open", "open", "waiting_for_input"]);
    await send("PostToolUse", { ...ask, tool_response: { answers: { DB: "SQLite" } } });
    assert.deepEqual([esc(db, "clarification").status, esc(db, "owner_question").status, status(db)], ["answered", "open", "active"]);
    // The owner can still answer, and the session gets it.
    handOverAnswer(db, answer());
    assert.equal(esc(db, "owner_question").status, "answered");
    const reply = JSON.stringify(await send("UserPromptSubmit", { session_id: "s1", cwd: "/synthetic/repo", prompt: "go on" }));
    assert.match(reply, /Align workspace: answer from Dana Lee/);
  });

test("a call id that names it does not close it either", () => {
  const { db } = tmpDb();
  put(db, {});
  const id = openOwnerQuestion(db, question());
  assert.equal(resolveOpenEscalations(db, "s1", "answered", Date.now(), id), 0);
  assert.equal(esc(db, "owner_question").status, "open");
});

test("a prompt dismisses the clarification and not the owner's question", async (t) => {
  const s = await supervisor(t);
  const d = await daemon();
  t.after(() => d.close());
  for (const [db, prompt] of [
    [s.db, () => s.post("/hook/claude/UserPromptSubmit", { session_id: "s1", prompt: "go" })],
    [d.ctx.db, () => hook(d.port, "claude", "UserPromptSubmit", { session_id: "s1", prompt: "go" })],
  ] as [Db, () => Promise<unknown>][]) {
    put(db, {});
    openEscalation(db, { session_id: "s1", harness: "codex", workstream_id: "w", kind: "clarification", question: "Which one?" });
    openOwnerQuestion(db, question());
    await prompt();
    assert.deepEqual([esc(db, "clarification").status, esc(db, "owner_question").status], ["dismissed", "open"]);
  }
});

test("the session does not wait on it: opening and closing it change no status", () => {
  const { db } = tmpDb();
  put(db, {});
  db.prepare("UPDATE sessions SET status = 'active'").run();
  openOwnerQuestion(db, question());
  assert.equal(status(db), "active");
  openEscalation(db, { session_id: "s1", harness: "codex", workstream_id: "w", kind: "clarification", question: "Which one?" });
  assert.equal(status(db), "waiting_for_input");
  assert.equal(closeOwnerQuestion(db, Q), true);
  assert.equal(status(db), "waiting_for_input", "the clarification still waits");
  assert.equal(closeOwnerQuestion(db, Q), false);
  assert.equal(esc(db, "owner_question").status, "dismissed");
});

test("a local supervisor cannot answer it, and its own messages do not crowd out the owner's", () => {
  const { db } = tmpDb();
  put(db, {});
  const id = openOwnerQuestion(db, question());
  const mine = { target: { session_id: "s1" }, mode: "next_turn" as const, message: "Carry on." };
  assert.throws(() => steer(db, { ...mine, reply_to_escalation_id: id }), refusedWith("escalation_not_local"));
  assert.throws(() => steer(db, { ...mine, reply_to_escalation_id: id, force: true }), refusedWith("escalation_not_local"));
  assert.deepEqual([esc(db, "owner_question").status, db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages").get()!.n], ["open", 0]);
  for (let i = 0; i < 2; i++) assert.equal(steer(db, mine).messages[0].origin, null);
  assert.throws(() => steer(db, mine), refusedWith("round_limit"));
  handOverAnswer(db, answer({ action: "defer" }));
  handOverAnswer(db, answer({ directive_id: "dir_2" }));
  // Nor do the owner's answers use up the supervisor's own limit, or go when it cancels its messages.
  db.prepare("DELETE FROM mailbox_messages WHERE origin IS NULL").run();
  steer(db, mine);
  assert.equal((control(db, null, { session_id: "s1", action: "cancel_pending_steer" }) as { cancelled: number }).cancelled, 1);
  assert.equal(answerDelivery(db, "dir_2")!.status, "pending");
});

test("Defer keeps it open with a later expiry, and Continue then closes it; neither is queued twice", () => {
  const { db } = tmpDb();
  put(db, {});
  const now = Date.now();
  openOwnerQuestion(db, question({ expires_at: now + 72 * HOUR }), now);
  const deferred = handOverAnswer(db, answer({ action: "defer", expires_at: now + 168 * HOUR }), now + HOUR);
  assert.deepEqual([esc(db, "owner_question").status, esc(db, "owner_question").expires_at], ["open", now + 168 * HOUR]);
  assert.deepEqual({ ...handOverAnswer(db, answer({ action: "defer" }), now + HOUR) }, deferred, "a repeated hand-over is the same message");
  handOverAnswer(db, answer({ directive_id: "dir_2" }), now + 49 * HOUR);
  assert.equal(esc(db, "owner_question").status, "answered");
  assert.throws(() => handOverAnswer(db, answer({ directive_id: "dir_3" }), now + 50 * HOUR), refusedWith("escalation_closed"));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages").get()!.n, 2);
});

test("an answer after the question's time, or to one that is not there, is refused", () => {
  const { db } = tmpDb();
  put(db, {});
  const now = Date.now();
  assert.throws(() => openOwnerQuestion(db, question({ session_id: "nobody" })), refusedWith("unknown_session"));
  openOwnerQuestion(db, question({ expires_at: now + HOUR }), now);
  assert.throws(() => handOverAnswer(db, answer(), now + HOUR), refusedWith("escalation_closed"));
  assert.throws(() => handOverAnswer(db, answer({ question_id: "aq_other" }), now), refusedWith("unknown_escalation"));
});

test("a worker's check-in gets the answer once, under the workspace's heading, and the prompt hook adds nothing", async (t) => {
  const s = await supervisor(t);
  put(s.db, {});
  const id = openOwnerQuestion(s.db, question());
  handOverAnswer(s.db, answer());
  const [m, ...rest] = (await checkin(s.db)).pending_steering;
  assert.equal(rest.length, 0);
  assert.deepEqual([m.origin, m.reply_to_escalation_id, m.mode], ["workspace", id, "next_turn"]);
  assert.match(m.message, HEADING);
  assert.equal(answerDelivery(s.db, "dir_1")!.status, "delivered");
  assert.deepEqual((await checkin(s.db)).pending_steering, []);
  assert.equal((await s.post("/hook/claude/UserPromptSubmit", { session_id: "s1", prompt: "go" })).offer, undefined);
});

test("the prompt hook gets there first: one delivery, never called a supervisor message", async (t) => {
  const s = await supervisor(t);
  put(s.db, {});
  openOwnerQuestion(s.db, question());
  handOverAnswer(s.db, answer());
  const { offer } = await s.post("/hook/claude/UserPromptSubmit", { session_id: "s1", prompt: "go" });
  assert.match(offer.text, HEADING);
  assert.ok(!offer.text.includes("supervisor"));
  await s.post(`/steering/ack/${offer.token}`, {});
  assert.equal(answerDelivery(s.db, "dir_1")!.status, "delivered");
  assert.equal((await s.post("/hook/claude/UserPromptSubmit", { session_id: "s1", prompt: "more" })).offer, undefined);
  assert.deepEqual((await checkin(s.db)).pending_steering, []);
});

test("an answer nobody collects in seven days reads expired and is never delivered", async () => {
  const { db } = tmpDb();
  put(db, {});
  const now = Date.now();
  openOwnerQuestion(db, question(), now);
  handOverAnswer(db, answer(), now);
  assert.equal(answerDelivery(db, "dir_1", now + ANSWER_TTL_MS - 1)!.status, "pending");
  assert.equal(answerDelivery(db, "dir_1", now + ANSWER_TTL_MS)!.status, "expired");
  assert.deepEqual((await checkin(db, now + ANSWER_TTL_MS)).pending_steering, []);
});

test("the open list shows both kinds, the owner's one last, with its question id and expiry", () => {
  const { db } = tmpDb();
  const now = Date.now();
  put(db, { at: now });
  openEscalation(db, { session_id: "s1", harness: "codex", workstream_id: "w", kind: "clarification", question: "Which one?" }, now - 1000);
  openOwnerQuestion(db, question({ expires_at: now + HOUR }), now);
  const list = waitingForInput(db, undefined, detectorConfig(), now);
  assert.deepEqual(list.map((a) => [a.severity, (a.detail as any).kind]), [["high", "clarification"], ["low", "owner_question"]]);
  assert.deepEqual([(list[1].detail as any).question_id, (list[1].detail as any).expires_at], [Q, new Date(now + HOUR).toISOString()]);
  assert.equal(waitingForInput(db, undefined, detectorConfig(), now + HOUR).length, 1, "one out of time is not listed");
});

test("the sync pass's four calls work over the private socket, and are not served anywhere else", async (t) => {
  const s = await supervisor(t);
  put(s.db, {});
  assert.deepEqual(await askSupervisor(s.socket, "read", { session_id: "s1" }), { ok: { steering: true, session: true, answers: {}, questions: {} } });
  assert.deepEqual(await askSupervisor(s.socket, "read", { session_id: "nobody" }), { ok: { steering: true, session: false, answers: {}, questions: {} } });
  const opened = await askSupervisor(s.socket, "open", question());
  assert.deepEqual(await askSupervisor(s.socket, "open", question()), opened);
  assert.deepEqual(await askSupervisor(s.socket, "open", question({ question_id: "aq_b", session_id: "nobody" })), { refused: "unknown_session" });
  assert.equal(((await askSupervisor(s.socket, "answer", answer())) as any).ok.status, "pending");
  assert.deepEqual(await askSupervisor(s.socket, "read", { directive_ids: ["dir_1", "dir_9"] }), { ok: { steering: true, session: false, answers: { dir_1: "pending" }, questions: {} } });
  assert.deepEqual(await askSupervisor(s.socket, "answer", answer({ directive_id: "dir_2" })), { refused: "escalation_closed" });
  assert.deepEqual(await askSupervisor(s.socket, "close", { question_id: Q }), { ok: { closed: false } });
  assert.equal(await askSupervisor(s.socket, "answer", { ...answer({ directive_id: "dir_3" }), action: "stop" as "continue" }), null);
  assert.deepEqual(await askSupervisor((await supervisor(t, false)).socket, "read", {}), { ok: { steering: false, session: false, answers: {}, questions: {} } });

  // Not on the loopback port, where any local program can call.
  const d = await daemon();
  t.after(() => d.close());
  assert.equal((await request(d.port, "POST", "/questions/open", question())).status, 404);
  // And the client talks to nothing but a socket only this user can open.
  assert.equal(await askSupervisor(path.join(tmpHome(), "missing.sock"), "read", {}), null);
  fs.chmodSync(s.socket, 0o666);
  assert.equal(await askSupervisor(s.socket, "read", { session_id: "s1" }), null);
  fs.chmodSync(s.socket, 0o600);
});

test("a ledger at version 13 keeps every row, and a second open changes nothing", () => {
  const { db, home } = tmpDb();
  put(db, {});
  for (const id of ["esc_a", "esc_b"]) openEscalation(db, { id, session_id: "s1", harness: "codex", workstream_id: "w", kind: "clarification", question: `Q ${id}`, options: ["x"] }, T0);
  for (let i = 0; i < 3; i++) steer(db, { target: { session_id: "s1" }, mode: "next_turn", message: `m${i}`, force: true }, T0);
  db.close();
  const file = path.join(home, "align.db");
  // The two tables as version 13 made them.
  const raw = new DatabaseSync(file);
  const old = "escalation_id, session_id, harness, workstream_id, kind, question_text, options_json, context_span_id, status, answer_message_id, created_at, resolved_at";
  raw.exec(`DROP INDEX mailbox_directive; DROP INDEX mailbox_peer_rate; DROP INDEX escalations_question;
    ALTER TABLE mailbox_messages DROP COLUMN origin; ALTER TABLE mailbox_messages DROP COLUMN from_harness; ALTER TABLE mailbox_messages DROP COLUMN from_cwd; ALTER TABLE mailbox_messages DROP COLUMN directive_id;
    CREATE TABLE e13 (escalation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, harness TEXT NOT NULL, workstream_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('decision_fork','permission_block','clarification')), question_text TEXT NOT NULL, options_json TEXT, context_span_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','dismissed')), answer_message_id TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER);
    INSERT INTO e13 SELECT ${old} FROM escalations; DROP TABLE escalations; ALTER TABLE e13 RENAME TO escalations;
    CREATE INDEX escalations_status ON escalations(status, created_at); CREATE INDEX escalations_session ON escalations(session_id);
    UPDATE meta SET value = '13' WHERE key = 'schema_version';`);
  const all = (d: DatabaseSync, t: string) => d.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }));
  const before = { e: all(raw, "escalations"), m: all(raw, "mailbox_messages") };
  assert.deepEqual([before.e.length, before.m.length], [2, 3]);
  raw.close();
  const schema = (d: DatabaseSync) => JSON.stringify(d.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all());
  const first = openDb(file);
  assert.deepEqual(all(first, "escalations"), before.e.map((r) => ({ ...r, question_id: null, expires_at: null })));
  assert.deepEqual(all(first, "mailbox_messages"), before.m.map((r) => ({ ...r, origin: null, directive_id: null, from_harness: null, from_cwd: null })));
  assert.equal(first.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()!.value, String(SCHEMA_VERSION));
  const [rows, made] = [all(first, "escalations"), schema(first)];
  first.close();
  const second = openDb(file);
  assert.deepEqual([all(second, "escalations"), schema(second)], [rows, made]);
  assert.match(openOwnerQuestion(second, question()), /^esc_/);
  second.close();
});
