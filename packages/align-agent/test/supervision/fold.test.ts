// One row per tool call. All sessions, files, commands and transcript lines here are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../src/supervision/db/open.ts";
import { put, tmpDb, tmpHome, daemon, hook, T0, MIN } from "./helpers.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { endOpenCalls } from "../../src/supervision/engine/ingest.ts";
import { foldBackfillSlice, scheduleFoldBackfill } from "../../src/supervision/engine/maintenance.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";

type EventRow = {
  event_id: number;
  ts: number;
  workstream_id: string;
  repo_root: string | null;
  status: string;
  args_redacted: string | null;
  duration_ms: number | null;
  file_hash_before: string | null;
  file_hash_after: string | null;
};

const rows = (db: Db, where = "1 = 1") => db.prepare(`SELECT * FROM exec_events WHERE ${where} ORDER BY event_id`).all() as unknown as EventRow[];
const startedRollup = (db: Db) => db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM rollup_events WHERE status = 'started'").get()?.n;

test("a hooked call ends as one row: arguments, hash before, duration and guardrail hits survive the fold", async () => {
  const d = await daemon();
  try {
    const db = d.ctx.db;
    const dir = tmpHome();
    const file = path.join(dir, "a.ts");
    fs.writeFileSync(file, "old");
    addGuardrail(db, { scope: "session", target_id: "f1", enforcement: "observe", rule_type: "deny_path_glob", rule_spec: { globs: ["**/a.ts"], ops: ["edit"] } });
    await hook(d.port, "claude", "SessionStart", { session_id: "f1", cwd: dir });
    const input = { file_path: file, old_string: "old", new_string: "new" };
    await hook(d.port, "claude", "PreToolUse", { session_id: "f1", cwd: dir, tool_name: "Edit", tool_use_id: "tu1", tool_input: input });
    assert.equal(rows(db, "call_id = 'tu1'").length, 1);
    fs.writeFileSync(file, "new");
    await hook(d.port, "claude", "PostToolUse", { session_id: "f1", cwd: dir, tool_name: "Edit", tool_use_id: "tu1", tool_input: input, tool_response: { success: true } });
    const r = rows(db, "call_id = 'tu1'");
    assert.equal(r.length, 1);
    assert.equal(r[0].status, "ok");
    assert.match(r[0].args_redacted ?? "", /old_string/);
    assert.ok(r[0].file_hash_before && r[0].file_hash_after && r[0].file_hash_before !== r[0].file_hash_after);
    assert.ok(r[0].duration_ms !== null && r[0].duration_ms >= 0);
    assert.equal(startedRollup(db), 0);
    const hits = db.prepare("SELECT event_id FROM guardrail_hits").all();
    assert.ok(hits.length >= 1 && hits.every((h) => h.event_id === r[0].event_id));
    // A call still running keeps its started row (the stalled-session detector reads it).
    await hook(d.port, "claude", "PreToolUse", { session_id: "f1", cwd: dir, tool_name: "Bash", tool_use_id: "tu2", tool_input: { command: "sleep 600" } });
    assert.deepEqual(rows(db, "call_id = 'tu2'").map((x) => x.status), ["started"]);
    assert.equal(startedRollup(db), 1);
  } finally {
    await d.close();
  }
});

test("the backfill folds stored pairs in time-boxed slices, keeps unmatched starts, fixes rollups, and is idempotent", () => {
  const { db } = tmpDb();
  // Pairs written by an earlier version: insert started and terminal rows without folding.
  const ins = db.prepare(
    `INSERT INTO exec_events (ts, session_id, harness, workstream_id, repo_root, call_id, kind, tool_name, target, args_redacted, status, exit_code)
     VALUES (?, 'old', 'synthetic-test', 'repo@main', '/synthetic/repo', ?, 'shell', 'Bash', 'npm test', ?, ?, ?)`,
  );
  for (let i = 0; i < 300; i++) {
    ins.run(T0 + i * 1000, `c${i}`, i % 2 ? '{"command":"npm test"}' : null, "started", null);
    if (i % 10 !== 9) ins.run(T0 + i * 1000 + 500, `c${i}`, null, i % 7 ? "ok" : "error", 0);
  }
  db.prepare("INSERT INTO rollup_events (day, workstream_id, repo_root, harness, kind, status, n) VALUES (?, 'repo@main', '/synthetic/repo', 'synthetic-test', 'shell', 'started', 300)").run(Math.floor(T0 / 86_400_000));
  const hitFor = rows(db, "call_id = 'c1' AND status = 'started'")[0].event_id;
  db.prepare("INSERT INTO guardrail_hits (ts, event_id, guardrail_id, session_id, workstream_id, enforcement, decision) VALUES (?, ?, 'g', 'old', 'repo@main', 'observe', 'observed')").run(T0, hitFor);
  scheduleFoldBackfill(db);
  let slices = 0;
  let r;
  do {
    r = foldBackfillSlice(db, 2, 25);
    slices++;
  } while (!r.done && slices < 1000);
  assert.ok(r.done);
  assert.ok(slices > 1, "the work was split into slices");
  assert.equal(rows(db, "status = 'started'").length, 30); // every tenth call never finished
  assert.equal(rows(db, "status <> 'started'").length, 270);
  assert.equal(startedRollup(db), 30);
  const c1 = rows(db, "call_id = 'c1'");
  assert.equal(c1.length, 1);
  assert.equal(c1[0].args_redacted, '{"command":"npm test"}');
  assert.equal(c1[0].duration_ms, 500);
  assert.equal(db.prepare("SELECT event_id FROM guardrail_hits").get()?.event_id, c1[0].event_id);
  const again = foldBackfillSlice(db);
  assert.deepEqual([again.done, again.folded], [true, 0]);
});

test("re-reading a transcript after the fold adds no rows", async () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  const f = path.join(base, ".claude", "projects", "-synthetic", "rr-sess.jsonl");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const iso = (dt: number) => new Date(now - dt).toISOString();
  fs.writeFileSync(f, [
    { type: "user", sessionId: "rr-sess", cwd: "/synthetic/rr", timestamp: iso(3 * MIN), message: { role: "user", content: "Run the synthetic tests." } },
    { type: "assistant", sessionId: "rr-sess", cwd: "/synthetic/rr", timestamp: iso(2 * MIN), message: { content: [{ type: "tool_use", id: "tu_rr", name: "Bash", input: { command: "npm test" } }] } },
    { type: "user", sessionId: "rr-sess", cwd: "/synthetic/rr", timestamp: iso(MIN), message: { content: [{ type: "tool_result", tool_use_id: "tu_rr", content: "ok\nExit code 0" }] } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const read = async () => {
    const t = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
    await t.discoverAsync(now);
    await t.pollAsync(now, 5000);
  };
  await read();
  assert.deepEqual(rows(db, "call_id = 'tu_rr'").map((x) => [x.status, x.duration_ms]), [["ok", MIN]]);
  db.prepare("DELETE FROM tail_files").run();
  await read();
  assert.equal(rows(db, "call_id = 'tu_rr'").length, 1);
  void put;
});

test("a start delivered after its completion enriches the terminal row without reopening the call", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const call = { call_id: "delayed", kind: "file_edit" as const, target: "/synthetic/repo/a.ts" };
  addGuardrail(db, { scope: "session", target_id: "s1", enforcement: "observe", rule_type: "deny_path_glob", rule_spec: { globs: ["**/a.ts"], ops: ["edit"] } });
  const terminal = put(db, { ...call, at: T0 + 40, file_hash_after: "after" });
  const priorSpans = db.prepare("SELECT * FROM exec_spans").all();
  const start = put(db, { ...call, at: T0, status: "started", args: { path: call.target }, file_hash_before: "before" });
  assert.equal(start.event_id, terminal.event_id);
  assert.equal(start.span_id, terminal.span_id);
  assert.ok(start.guardrail?.matches.length);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM guardrail_hits WHERE event_id = ?").get(terminal.event_id)?.n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 0);
  assert.equal(startedRollup(db), 0);
  assert.deepEqual(db.prepare("SELECT * FROM exec_spans").all(), priorSpans);
  const calls = rows(db);
  assert.equal(calls.length, 1);
  const [row] = calls;
  assert.equal(row.duration_ms, 40);
  assert.equal(row.file_hash_before, "before");
  assert.equal(row.file_hash_after, "after");
  assert.match(row.args_redacted ?? "", /a\.ts/);
});

test("a reused call ID in a new session or after a prior completion stays open", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const call = { call_id: "shared", kind: "file_read" as const, target: "/synthetic/repo/a.ts" };
  put(db, { ...call, at: T0 + 50 });
  put(db, { ...call, at: T0, status: "started", session_id: "other" });
  put(db, { ...call, at: T0 + 51, status: "started" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 2);
  assert.equal(startedRollup(db), 2);
});

test("an old completion cannot close a newer call with the same ID, even during backfill", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const call = { call_id: "reused", target: "/synthetic/repo/a.ts" };
  const current = put(db, { ...call, at: T0 + 50, status: "started" });
  const prior = put(db, { ...call, at: T0 + 30 });
  scheduleFoldBackfill(db);
  assert.equal(foldBackfillSlice(db).folded, 0);
  const late = put(db, { ...call, at: T0 + 10, status: "started" });
  assert.equal(late.event_id, prior.event_id);
  assert.equal(db.prepare("SELECT event_id FROM open_calls").get()?.event_id, current.event_id);
  assert.equal(startedRollup(db), 1);
  put(db, { ...call, at: T0 + 70 });
  assert.equal(startedRollup(db), 0);
  assert.deepEqual(rows(db).map((row) => row.duration_ms), [20, 20]);
});

test("ambiguous completions or conflicting identities do not absorb a delayed start", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  for (const call_id of ["multiple", "agent", "tool"]) {
    const call = { call_id, target: "/synthetic/repo/a.ts", tool_name: "Read", subagent_id: "one" };
    put(db, { ...call, at: T0 + 50 });
    if (call_id === "multiple") put(db, { ...call, at: T0 + 40 });
    put(db, {
      ...call, at: T0, status: "started",
      subagent_id: call_id === "agent" ? "two" : call.subagent_id,
      tool_name: call_id === "tool" ? "Other" : call.tool_name,
    });
  }
  assert.equal(startedRollup(db), 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 3);
});

const sharedCall = { call_id: "reused-between-repos", kind: "file_edit" as const, target: "/synthetic/shared/a.ts" };

function* permutations(remaining: string): Generator<string> {
  if (!remaining) yield "";
  for (const digit of remaining) {
    for (const tail of permutations(remaining.replace(digit, ""))) yield digit + tail;
  }
}

for (const order of permutations("0123")) {
  test("a reused call ID stays in its workspace, arrival order " + order, (t) => {
    const { db } = tmpDb();
    t.after(() => db.close());
    addGuardrail(db, { scope: "session", target_id: "s1", enforcement: "observe", rule_type: "deny_path_glob",
      rule_spec: { globs: ["**/a.ts"], ops: ["edit"] } });
    for (const digit of order) {
      const index = Number(digit);
      const name = index < 2 ? "a" : "b";
      const start = index % 2 === 0;
      put(db, {
        ...sharedCall, at: T0 + 10 * index, repo_root: "/synthetic/" + name,
        status: start ? "started" : "ok",
        ...(start ? { file_hash_before: name } : { file_hash_after: name + "2" }),
      });
      if (order === "0231" && index === 3) {
        assert.equal(db.prepare("SELECT ts FROM open_calls").get()?.ts, T0);
      }
    }
    const calls = rows(db).sort((a, b) => a.ts - b.ts);
    assert.deepEqual(calls.map(r => [r.repo_root, r.file_hash_before, r.file_hash_after, r.duration_ms]), [
      ["/synthetic/a", "a", "a2", 10], ["/synthetic/b", "b", "b2", 10],
    ]);
    const hits = db.prepare("SELECT event_id, workstream_id FROM guardrail_hits ORDER BY event_id").all();
    assert.equal(hits.length, 2);
    for (const call of calls) {
      assert.ok(hits.some(h => h.event_id === call.event_id && h.workstream_id === call.workstream_id));
    }
    assert.equal(startedRollup(db), 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 0);
  });
}

test("backfill skips a terminal row from a different branch with the same call ID", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  put(db, { ...sharedCall, status: "started", file_hash_before: "main-only" });
  // Seed old pairs directly so ingestion cannot do the repair for the backfill.
  const insert = db.prepare(`INSERT INTO exec_events (ts, session_id, harness, workstream_id, repo_root, call_id, kind, target, status)
    SELECT ?, session_id, harness, ?, repo_root, call_id, kind, target, 'ok' FROM exec_events WHERE status = 'started'`);
  const workstream = rows(db)[0].workstream_id;
  insert.run(T0 + 2, workstream + "-other");
  insert.run(T0 + 5, workstream);
  scheduleFoldBackfill(db);
  assert.equal(foldBackfillSlice(db, 1000).folded, 1);
  assert.deepEqual(rows(db).map(r => [r.file_hash_before, r.duration_ms]), [[null, null], ["main-only", 5]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 0);
});

for (const late of [false, true]) {
  test(`a cleared call cannot reopen or borrow another workspace's check (late terminal: ${late})`, (t) => {
    const { db } = tmpDb();
    t.after(() => db.close());
    addGuardrail(db, { scope: "session", target_id: "s1", enforcement: "observe", rule_type: "deny_path_glob",
      rule_spec: { globs: ["**/a.ts"], ops: ["edit"] } });
    const other = { ...sharedCall, repo_root: "/synthetic/elsewhere" };
    put(db, { ...sharedCall, at: T0, status: "started" });
    endOpenCalls(db, "s1");
    const current = put(db, { ...other, at: T0 + 10, status: "started" });
    if (late) {
      const completion = put(db, { ...sharedCall, at: T0 + 5 });
      assert.ok(completion.guardrail?.matches.length);
      assert.equal(db.prepare("SELECT event_id FROM open_calls").get()?.event_id, current.event_id);
    }
    put(db, { ...other, at: T0 + 20 });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 0);
  });
}

test("a pending call stored with the legacy key closes by its original event", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  put(db, { ...sharedCall, at: T0, status: "started" });
  db.prepare("UPDATE open_calls SET call_id = ?").run(sharedCall.call_id);
  put(db, { ...sharedCall, at: T0 + 1 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get()?.n, 0);
  assert.equal(rows(db)[0].duration_ms, 1);
});

for (const [field, mismatch] of [
  ["subagent", { subagent_id: "two" }],
  ["tool", { tool_name: "Other" }],
  ["path", { target: "/synthetic/repo/b.ts" }],
  ["kind", { kind: "file_edit" as const }],
] as const) {
  test(`a conflicting ${field} cannot consume a start during ingest or backfill`, (t) => {
    const { db } = tmpDb();
    t.after(() => db.close());
    const call = { call_id: "same", kind: "file_read" as const, target: "/synthetic/repo/a.ts",
      tool_name: "Read", subagent_id: "one" };
    const start = put(db, { ...call, at: T0, status: "started", file_hash_before: "first" });
    const other = put(db, { ...call, ...mismatch, at: T0 + 5 });
    assert.equal(startedRollup(db), 1);
    scheduleFoldBackfill(db);
    assert.equal(foldBackfillSlice(db, 1000).folded, 0);
    assert.equal(db.prepare("SELECT event_id FROM open_calls").get()?.event_id, start.event_id);
    assert.equal(rows(db).find(r => r.event_id === other.event_id)?.file_hash_before, null);
    const own = put(db, { ...call, at: T0 + 10 });
    assert.equal(startedRollup(db), 0);
    assert.equal(rows(db).find(r => r.event_id === own.event_id)?.file_hash_before, "first");
  });
}

test("overlapping calls from different workers keep separate starts under one provider ID", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const call = { call_id: "overlap", tool_name: "Read", target: "/synthetic/file" };
  const first = put(db, { ...call, at: T0, status: "started", subagent_id: "one", file_hash_before: "a" });
  put(db, { ...call, at: T0 + 1, status: "started", subagent_id: "two", file_hash_before: "b" });
  put(db, { ...call, at: T0 + 2, subagent_id: "two" });
  assert.equal(db.prepare("SELECT event_id FROM open_calls").get()?.event_id, first.event_id);
  put(db, { ...call, at: T0 + 4, subagent_id: "one" });
  assert.deepEqual(rows(db).map(r => [r.file_hash_before, r.duration_ms]), [["b", 1], ["a", 4]]);
});

test("one ambiguous completion cannot collapse two possible starts, including after backfill", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const call = { call_id: "ambiguous", target: "/synthetic/file" };
  put(db, { ...call, at: T0, status: "started", file_hash_before: "a" });
  put(db, { ...call, at: T0 + 1, status: "started", file_hash_before: "b" });
  put(db, { ...call, at: T0 + 2 });
  assert.equal(startedRollup(db), 2);
  scheduleFoldBackfill(db);
  assert.equal(foldBackfillSlice(db, 1000).folded, 0);
  assert.deepEqual(rows(db).map(r => r.file_hash_before), ["a", "b", null]);
});

test("a late start cannot claim an already ambiguous terminal", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const call = { call_id: "late-overlap", target: "/synthetic/file" };
  put(db, { ...call, at: T0, status: "started", subagent_id: "one" });
  put(db, { ...call, at: T0 + 1, status: "started", subagent_id: "two" });
  const terminal = put(db, { ...call, at: T0 + 10 });
  const late = put(db, { ...call, at: T0 + 2, status: "started", subagent_id: "three", file_hash_before: "c" });
  assert.notEqual(late.event_id, terminal.event_id);
  assert.equal(startedRollup(db), 3);
  scheduleFoldBackfill(db);
  assert.equal(foldBackfillSlice(db, 1000).folded, 0);
  assert.equal(rows(db).find(row => row.event_id === terminal.event_id)?.file_hash_before, null);
});
