// What counts as a loop: small edits with passing checks in between are work, a loop that ended well is no waste, and a
// notice says that a message waits for the session only when Align hands messages over. All sessions, commands and files
// are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, put, T0, tmpDb } from "./helpers.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { setBreakerMessages } from "../../src/supervision/engine/breakers.ts";
import { ingestEvent, type ExecEventInput } from "../../src/supervision/engine/ingest.ts";
import { verificationFor } from "../../src/supervision/engine/status.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { buildHandoff } from "../../src/supervision/engine/handoff.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { observeHook } from "../../src/supervision/workspace-hook.ts";
import { missionIdFor, seedMission } from "./mc-support/fixtures.ts";

const FILE = "/synthetic/repo/src/export.ts";
const ALL = { sql: "1 = 1", args: [] };
const SEC = 1000;
const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX" : false };
/** One live event, judged at its own time. */
const live = (db: Db, at: number, over: Partial<ExecEventInput>) => ingestEvent(db, {
  ts: at, session_id: "s1", harness: "claude-code", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell", target: "git status", status: "ok", ...over,
}, at);
const edit = (db: Db, at: number, file = FILE) => live(db, at, { kind: "file_edit", target: file });
const run = (db: Db, at: number, cmd: string, exit = 0) => live(db, at, { target: cmd, status: exit ? "error" : "ok", exit_code: exit });
const waste = (db: Db) => (db.prepare("SELECT waste_reason FROM exec_spans WHERE is_waste = 1 ORDER BY started_at").all() as { waste_reason: string }[]).map((r) => r.waste_reason);
const notices = (db: Db) => (db.prepare("SELECT title, body FROM notifications WHERE channel = 'terminal' AND source_type = 'circuit_breaker' ORDER BY created_at, rowid").all() as { title: string; body: string }[]);
const state = (db: Db, now: number) => verificationFor(db, ALL, { label: "24h", from: now - 1440 * MIN, to: now + 1 }, now).state;

test("small edits with a passing check after each are not a loop", () => {
  for (const check of ["npx tsc --noEmit", "npm run build", "npx eslint src/export.ts", "npm test"]) {
    const { db } = tmpDb();
    for (let i = 0; i < 9; i++) {
      edit(db, T0 + i * 40 * SEC);
      run(db, T0 + i * 40 * SEC + 20 * SEC, check);
    }
    assert.deepEqual([waste(db), notices(db)], [[], []], check);
    assert.deepEqual({ ...db.prepare("SELECT MAX(max_file_edits) AS n, MAX(thrashed_file) AS f FROM exec_spans").get() }, { n: 1, f: null }, check);
  }
  // A formatter's pass, a failing check, one that ran no tests, and one that only prints its version end nothing.
  const { db } = tmpDb();
  for (let i = 0; i < 6; i++) {
    edit(db, T0 + i * 40 * SEC);
    if (i === 0) run(db, T0 + i * 40 * SEC + 20 * SEC, "npx prettier --check .");
    if (i === 1) run(db, T0 + i * 40 * SEC + 20 * SEC, "npx tsc --noEmit", 1);
    if (i === 2) live(db, T0 + i * 40 * SEC + 20 * SEC, { target: "npm test", exit_code: 0, output: "No tests found, exiting with code 0" });
    if (i === 3) run(db, T0 + i * 40 * SEC + 20 * SEC, "npx tsc --version");
  }
  assert.deepEqual(waste(db), [`5 edits to ${FILE} within 15m with no passing check`]);
  assert.equal(notices(db).length, 2);
});

test("spend is waste only while the loop is one: a passing check ends it, across work spans", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 6; i++) edit(db, T0 + i * 30 * SEC);
  recordSpend(db, { request_key: "r1", ts: T0 + 60 * SEC, session_id: "s1", harness: "claude-code", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 100_000, output_tokens: 10_000 });
  // The span ends on a pause of 6 minutes; the loop goes on in the next one.
  for (let i = 0; i < 5; i++) edit(db, T0 + 9 * MIN + i * 30 * SEC);
  const at = T0 + 12 * MIN;
  assert.equal(waste(db).length, 2);
  assert.equal(state(db, at), "stuck_loop");
  assert.equal((brief(db, { window: "24h" }, at) as any).summary.waste_usd, 0.6);
  run(db, at, "npx tsc --noEmit");
  assert.deepEqual(waste(db), []);
  assert.equal(state(db, at + SEC), "check_passed");
  const b = brief(db, { window: "24h", include: ["summary", "attention"] }, at + SEC) as any;
  assert.equal(b.summary.waste_usd ?? 0, 0);
  assert.deepEqual(b.attention.filter((a: any) => a.type === "spin_loop"), []);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT kind, summary FROM exec_spans").all()), /waste|spin_loop/);

  // Never checked: still a loop when the session stopped, and still waste.
  const left = tmpDb().db;
  for (let i = 0; i < 6; i++) edit(left, T0 + i * 30 * SEC);
  run(left, T0 + 4 * MIN, "git status");
  assert.equal(waste(left).length, 1);
});

test("the handoff lists a file edited again and again until a check passes; a formatter's pass is none", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 6; i++) edit(db, T0 + i * 30 * SEC);
  const id = missionIdFor("loops:handoff");
  seedMission(db, { mission_id: id, title: "export", repo_root: "/synthetic/repo", updated_at: T0 });
  db.prepare("UPDATE sessions SET mission_id = ?").run(id);
  const listed = (now: number) => buildHandoff(db, id, now)!.packet.unresolved.thrashing.length;
  run(db, T0 + 4 * MIN, "npx prettier --check .");
  assert.equal(listed(T0 + 5 * MIN), 1);
  run(db, T0 + 6 * MIN, "npx tsc --noEmit");
  assert.equal(listed(T0 + 7 * MIN), 0);
});

test("a command that kept failing is a loop until it succeeds; another check does not end it", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 4; i++) run(db, T0 + i * 30 * SEC, "npm test", 1);
  run(db, T0 + 3 * MIN, "npx tsc --noEmit");
  assert.deepEqual(waste(db), ['4 consecutive failures of "npm test"']);
  run(db, T0 + 4 * MIN, "npm test");
  assert.deepEqual(waste(db), []);
});

test("a check whose result was read late from the app's log ends the loop it was part of, and no other", () => {
  const { db } = tmpDb();
  const loop = (from: number) => {
    for (let i = 0; i < 5; i++) edit(db, from + i * 20 * SEC);
  };
  loop(T0);
  loop(T0 + 40 * MIN);
  assert.equal(waste(db).length, 2);
  // Read a few seconds later, with the time it ran: between the second run of edits.
  ingestEvent(db, { ts: T0 + 40 * MIN + 50 * SEC, session_id: "s1", harness: "claude-code", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell", target: "npx tsc --noEmit", status: "ok", exit_code: 0 }, T0 + 42 * MIN);
  assert.equal(waste(db).length, 0, "it also came after the first run of edits");
  const other = tmpDb().db;
  for (let i = 0; i < 5; i++) edit(other, T0 + 40 * MIN + i * 20 * SEC);
  ingestEvent(other, { ts: T0, session_id: "s1", harness: "claude-code", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell", target: "npx tsc --noEmit", status: "ok", exit_code: 0 }, T0 + 42 * MIN);
  assert.equal(waste(other).length, 1, "a pass from long before the edits ends nothing");
});

test("a test run with no result is not counted as passed in the work's summary", () => {
  const { db } = tmpDb();
  run(db, T0, "npm test", 1);
  live(db, T0 + 10 * SEC, { target: "npm test | tail -5", status: "unconfirmed" });
  assert.deepEqual((db.prepare("SELECT summary FROM exec_spans").all() as { summary: string }[]).map((r) => r.summary.replace(/ over .*/, "")), ["shell_task: ran 2 commands (1 failed); 2 test runs (0 passed, 1 failed, 1 with no result)"]);
});

test("the notice says a message waits for the session only when Align hands messages over, and it is then handed over", posixOnly, async (t) => {
  for (const steering of [false, true]) {
    const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-loop-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // The service as it is installed: on its private socket, where Align's own messages need --steering.
    const d = await startDaemon({ home: path.join(root, "sup"), workers: false, privateSocket: true, wake: null, steering });
    try {
      const send = (event: string, id: string) => observeHook(d.socketPath!, "claude", event, JSON.stringify({ session_id: "s1", cwd: root, tool_name: "Edit", tool_use_id: id, tool_input: { file_path: path.join(root, "export.ts"), old_string: "a", new_string: "b" }, ...(event === "PostToolUse" ? { tool_response: {} } : {}) }), null, true, false, true, null, false, 5000);
      for (let i = 0; i < 6; i++) await send("PostToolUse", `e${i}`);
      assert.deepEqual(notices(d.ctx.db).map((n) => n.body.replace(/^.* in between\. /, "")), steering
        ? ["Align has a message waiting for it: run the check that covers the file first.", "Align has a message waiting for it: stop and explain the problem."]
        : Array(2).fill("Align sent it nothing, because messages to sessions are off. Open the session to see what it is doing."));
      const next = await send("PreToolUse", "e7");
      assert.equal(next?.offer?.text.includes("Run the test or type check that covers it before editing again.") ?? false, steering);
      assert.equal((d.ctx.db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages").get() as { n: number }).n, steering ? 2 : 0);
    } finally {
      await d.close();
    }
  }
});

test("a session that checks in for its messages gets this one too, whatever the service sends", () => {
  setBreakerMessages(false);
  const { db } = tmpDb();
  db.prepare("INSERT INTO mcp_clients (mcp_session_id, worker_session_id, client_name, created_at, last_seen_at) VALUES ('synthetic-client', 's1', 'synthetic', ?, ?)").run(T0, T0);
  for (let i = 0; i < 4; i++) edit(db, T0 + i * 30 * SEC);
  assert.match(notices(db)[0].body, /Align has a message waiting for it: run the check that covers the file first\.$/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE to_session_id = 's1'").get() as { n: number }).n, 1);
});

test("one looping session is one item in the attention list, with all of its loops' spend", () => {
  const { db } = tmpDb();
  for (let k = 0; k < 4; k++) for (let i = 0; i < 5; i++) put(db, { at: T0 + k * 20 * MIN + i * SEC, session_id: "looping", kind: "file_edit", target: FILE });
  for (let i = 0; i < 5; i++) put(db, { at: T0 + 61 * MIN + i * SEC, session_id: "other", kind: "file_edit", target: "/synthetic/repo/src/b.ts" });
  const items = ((brief(db, { window: "24h", include: ["attention"] }, T0 + 65 * MIN) as any).attention as any[]).filter((a) => a.type === "spin_loop");
  assert.deepEqual(items.map((a) => [a.session_id, a.detail.spans ?? 1, a.detail.events]), [["other", 1, 5], ["looping", 4, 20]]);
});
