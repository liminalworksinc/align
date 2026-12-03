// Antigravity's real transcript layout (dot-directory, double-encoded argument strings, CHECKPOINT usage lines) and the
// Claude <bash-*> prompt wrappers. Every line below is SYNTHETIC in those shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { put, tmpDb, tmpHome, fakeRepo, T0, MIN } from "./helpers.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { cleanPrompt } from "../../src/supervision/engine/ingest.ts";
import { isCodeFile } from "../../src/supervision/engine/codefiles.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { brief } from "../../src/supervision/engine/brief.ts";

test("Antigravity transcripts under brain/<id>/.system_generated/logs are discovered, one session per conversation", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const repo = fakeRepo("agrepo", "main");
  const now = Date.now();
  const at = (m: number) => new Date(now - 60 * MIN + m * MIN).toISOString();
  const enc = (s: string) => JSON.stringify(s); // Antigravity encodes argument strings a second time
  for (const conv of ["conv-aaa", "conv-bbb"]) {
    const f = path.join(base, ".gemini", "antigravity", "brain", conv, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, [
      { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", created_at: at(0), content: `<bash-stdout>noise</bash-stdout>` },
      { step_index: 1, source: "USER", type: "USER_INPUT", status: "DONE", created_at: at(1), content: `Refactor ${conv}` },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(2), model: "gemini-2.5-flash", input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100,
        tool_calls: [{ name: "edit_file", args: { Path: enc(path.join(repo, "src", "a.ts")), Target: enc("x"), Replacement: enc("y") } }, { name: "call_mcp_tool", args: { ServerName: enc("linear"), ToolName: enc("get_issue"), Arguments: enc("{}") } }] },
      { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: at(3), input_tokens: 500, cache_read_tokens: 0, output_tokens: 50, content: "summary" },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  }
  // A transcript at the generic location is still found by the fallback glob.
  const g = path.join(base, ".gemini", "antigravity", "conv-ccc", "transcript.jsonl");
  fs.mkdirSync(path.dirname(g), { recursive: true });
  fs.writeFileSync(g, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: at(5), model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1 }) + "\n");

  const t = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  t.poll(now);
  assert.equal(t.stats.files, 3);
  const sessions = db.prepare("SELECT session_id, harness, workstream_id, latest_user_prompt FROM sessions ORDER BY session_id").all() as any[];
  assert.deepEqual(sessions.map((s) => [s.session_id, s.harness, s.workstream_id, s.latest_user_prompt]), [
    ["conv-aaa", "antigravity", "agrepo@main", "Refactor conv-aaa"],
    ["conv-bbb", "antigravity", "agrepo@main", "Refactor conv-bbb"],
    ["conv-ccc", "antigravity", "unknown@nogit", null],
  ]);
  const ev = db.prepare("SELECT kind, target FROM exec_events WHERE session_id = 'conv-aaa' ORDER BY event_id").all() as any[];
  assert.deepEqual(ev.map((e) => [e.kind, e.target]), [["file_edit", path.join(repo, "src", "a.ts")], ["mcp", "linear/get_issue"]]);
  const spend = db.prepare("SELECT request_key, model, pricing_basis, unpriced_reason FROM spend_events WHERE session_id = 'conv-aaa' ORDER BY request_key").all() as any[];
  assert.deepEqual(spend.map((r) => [r.request_key, r.model, r.pricing_basis, r.unpriced_reason]), [
    ["antigravity:conv-aaa:step:2", "gemini-2.5-flash", "estimated", null],
    ["antigravity:conv-aaa:step:3", "antigravity-checkpoint", "unpriced", "unknown_model"],
  ]);
  const b = brief(db, { window: "2h", group_by: "harness", include: ["workstreams"] }, now) as any;
  assert.deepEqual(b.workstreams.map((w: any) => w.id), ["antigravity"]);
});

test("<bash-input>/<bash-stdout>/<bash-stderr> are not user prompts", () => {
  assert.equal(cleanPrompt("<bash-input>ls -la</bash-input>"), null);
  assert.equal(cleanPrompt("<bash-stdout>total 8</bash-stdout><bash-stderr></bash-stderr>"), null);
  assert.equal(cleanPrompt("<bash-stdout>x</bash-stdout>\nnow fix the failing test"), "now fix the failing test");
});

test(".jsonl data files are not code and do not fire spin loops", () => {
  assert.equal(isCodeFile("/r/data/answers.jsonl"), false);
  const { db } = tmpDb();
  let last: any;
  for (let i = 0; i < 6; i++) last = put(db, { at: T0 + i * MIN, kind: "file_edit", target: "/synthetic/repo/data/answers.jsonl" });
  assert.equal(last.spin, null);
});

test("the v5 migration clears stored spin loops on non-code files and bash-wrapper prompts", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  const db = openDb(file);
  for (let i = 0; i < 5; i++) put(db, { at: T0 + i * MIN, session_id: "c", kind: "file_edit", target: "/synthetic/repo/src/a.ts" });
  db.prepare("UPDATE sessions SET latest_user_prompt = '<bash-stdout>x</bash-stdout>', latest_user_prompt_at = ?").run(T0);
  // A spin span recorded under the old rule on a .jsonl file.
  db.prepare("UPDATE exec_spans SET waste_reason = '5 edits to /synthetic/repo/data/answers.jsonl within 15m with no passing test'").run();
  db.prepare("UPDATE meta SET value = '4' WHERE key = 'schema_version'").run();
  db.close();
  const again = openDb(file);
  const s = again.prepare("SELECT is_waste, waste_reason, kind FROM exec_spans").get() as any;
  assert.deepEqual({ ...s }, { is_waste: 0, waste_reason: null, kind: "editing" });
  assert.equal((again.prepare("SELECT latest_user_prompt FROM sessions").get() as any).latest_user_prompt, null);
  again.close();
});

test("Antigravity USER_REQUEST wrappers keep only the request; ~/.gemini paths never pick the workstream", async () => {
  assert.equal(cleanPrompt("<USER_REQUEST> check now again </USER_REQUEST> <ADDITIONAL_METADATA> The current local time is: x </ADDITIONAL_METADATA>"), "check now again");
  const { parseAntigravityLine, initAntigravityState } = await import("../../src/supervision/spend/antigravity.ts");
  const st = initAntigravityState("/h/.gemini/antigravity/brain/conv-x/.system_generated/logs/transcript.jsonl");
  const out = parseAntigravityLine(JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date().toISOString(), model: "m", input_tokens: 1, output_tokens: 1,
    tool_calls: [{ name: "write_file", args: { Path: JSON.stringify("/h/.gemini/antigravity/brain/conv-x/scratch/15/plan.md") } }, { name: "read_file", args: { Path: JSON.stringify("/h/work/proj/src/a.ts") } }] }), st);
  assert.deepEqual(out.filter((e: any) => e.kind === "session" && e.cwd).map((e: any) => e.cwd), ["/h/work/proj/src"]);
});

test("rebuilt rollups match the incrementally maintained ones", async () => {
  const { rebuildRollups } = await import("../../src/supervision/engine/rollup.ts");
  const { recordSpend } = await import("../../src/supervision/spend/record.ts");
  const { db } = tmpDb();
  for (let i = 0; i < 20; i++) put(db, { at: T0 + i * 3_600_000, session_id: `s${i % 3}`, kind: i % 2 ? "file_edit" : "shell", target: i % 2 ? `/synthetic/repo/f${i % 4}.ts` : "npm test", status: i % 5 ? "ok" : "error" });
  for (let i = 0; i < 6; i++) recordSpend(db, { request_key: `r${i}`, ts: T0 + i * 7_200_000, session_id: "s0", harness: "synthetic-test", provider: "anthropic", model: i % 2 ? "claude-sonnet-5-5" : "synthetic-unknown", input_tokens: 100, output_tokens: 10 });
  const snap = () => ["rollup_events", "rollup_edits", "rollup_spend"].map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2, 3, 4, 5, 6`).all()));
  const before = snap();
  rebuildRollups(db);
  assert.deepEqual(snap(), before);
});

test("a >= comparison is not a redirect to a file named '='", async () => {
  const { shellWriteTargets } = await import("../../src/supervision/engine/commands.ts");
  assert.deepEqual(shellWriteTargets("[ $n >= 3 ] && echo ok > out.txt"), ["out.txt"]);
  assert.deepEqual(shellWriteTargets("test 5 >=3"), []);
});
