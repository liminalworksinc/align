// One row per tool call. All sessions, files, commands and transcript lines here are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpHome, daemon, hook, T0, MIN } from "./helpers.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { foldBackfillSlice, scheduleFoldBackfill } from "../../src/supervision/engine/maintenance.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";

const rows = (db: any, where = "1 = 1") => db.prepare(`SELECT * FROM exec_events WHERE ${where} ORDER BY event_id`).all() as any[];
const startedRollup = (db: any) => (db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM rollup_events WHERE status = 'started'").get() as any).n;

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
    assert.match(r[0].args_redacted, /old_string/);
    assert.ok(r[0].file_hash_before && r[0].file_hash_after && r[0].file_hash_before !== r[0].file_hash_after);
    assert.ok(r[0].duration_ms >= 0);
    assert.equal(startedRollup(db), 0);
    const hits = db.prepare("SELECT event_id FROM guardrail_hits").all() as any[];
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
  const hitFor = (rows(db, "call_id = 'c1' AND status = 'started'")[0] as any).event_id;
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
  assert.equal((db.prepare("SELECT event_id FROM guardrail_hits").get() as any).event_id, c1[0].event_id);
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
