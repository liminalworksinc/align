// Backfilled history keeps the transcript's own times, and docs never count as untested code. SYNTHETIC transcripts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpHome, T0, MIN } from "./helpers.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { isCodeFile } from "../../src/supervision/engine/codefiles.ts";

function claudeFile(base: string, session: string, lines: unknown[], mtime: Date) {
  const f = path.join(base, ".claude", "projects", "-synthetic", `${session}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  fs.utimesSync(f, mtime, mtime);
  return f;
}
const roots = (base: string) => ({ claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });

test("backfilled tool calls keep their transcript time; untimed replay lines never stamp 'now'", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  const old = new Date(now - 5 * 86_400_000);
  const at = (m: number) => new Date(old.getTime() + m * MIN).toISOString();
  const use = { type: "tool_use", id: "toolu_old", name: "Bash", input: { command: "npm test" } };
  const result = { type: "tool_result", tool_use_id: "toolu_old", content: "ok" };
  claudeFile(base, "old-sess", [
    { type: "user", sessionId: "old-sess", cwd: "/synthetic/repo", timestamp: at(0), message: { role: "user", content: "run the tests" } },
    { type: "assistant", sessionId: "old-sess", timestamp: at(1), requestId: "req_o", message: { id: "m", model: "claude-sonnet-5-5", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 }, content: [use] } },
    // Newer Claude Code writes replays of the API request with no timestamp; they must not count as new activity.
    { type: "api-request-blob", sessionId: "old-sess", message: { role: "user", content: [result] } },
    { type: "user", sessionId: "old-sess", timestamp: at(2), message: { role: "user", content: [result] } },
  ], old);
  new Tailer(db, roots(base)).poll(now);
  // One row per call: the started row is folded into the terminal row, which keeps the call's duration.
  const ev = db.prepare("SELECT ts, status, duration_ms FROM exec_events WHERE call_id = 'toolu_old' ORDER BY event_id").all() as any[];
  assert.deepEqual(ev.map((e) => [new Date(e.ts).toISOString(), e.status, e.duration_ms]), [[at(2), "ok", Date.parse(at(2)) - Date.parse(at(1))]]);
  const s = db.prepare("SELECT last_active_at, status FROM sessions WHERE session_id = 'old-sess'").get() as any;
  assert.equal(new Date(s.last_active_at).toISOString(), at(2));
  assert.equal(s.status, "idle"); // five-day-old history never makes a session live
  for (const r of db.prepare("SELECT ts FROM exec_events UNION ALL SELECT ended_at FROM exec_spans UNION ALL SELECT ts FROM spend_events").all() as any[]) {
    assert.ok(r.ts < now - 4 * 86_400_000, `a row was stamped ${new Date(r.ts).toISOString()}`);
  }
  const b2h = brief(db, { window: "2h", group_by: "workstream" }, now) as any;
  assert.equal(b2h.summary.sessions.total, 0);
  assert.equal(b2h.summary.exec_events, 0);
  assert.deepEqual(b2h.workstreams, []);
  const b7d = brief(db, { window: "7d", group_by: "workstream" }, now) as any;
  assert.equal(b7d.summary.sessions.total, 1);
  assert.equal(b7d.summary.sessions.live, 0);
});

test("a line without a timestamp takes the file's last seen time, else its mtime, never the read time", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  const mtime = new Date(now - 3 * 86_400_000);
  claudeFile(base, "nots", [
    { type: "user", sessionId: "nots", cwd: "/synthetic/repo", message: { role: "user", content: "no timestamp anywhere" } },
  ], mtime);
  new Tailer(db, roots(base)).poll(now);
  const s = db.prepare("SELECT last_active_at, latest_user_prompt_at FROM sessions WHERE session_id = 'nots'").get() as any;
  assert.equal(Math.round(s.last_active_at / 1000), Math.round(mtime.getTime() / 1000));
  assert.equal(Math.round(s.latest_user_prompt_at / 1000), Math.round(mtime.getTime() / 1000));
});

test("docs, notes, logs, checksums and memory files are not code", () => {
  for (const f of ["/r/spec.md", "/r/NOTES.TXT", "/r/a.rst", "/r/an109.out", "/r/run.log", "/r/FROZEN.sha256", "/r/research/PACKET-SHA256SUMS", "/u/.claude/projects/x/memory/apps.ts", "memory/x.py", "/r/README.markdown"]) assert.equal(isCodeFile(f), false, f);
  for (const f of ["/r/src/a.ts", "/r/main.py", "/r/Makefile", "/r/memoryview.c", "/r/src/memory_pool.rs"]) assert.equal(isCodeFile(f), true, f);
});

test("five quick edits to a doc or memory file are not a spin loop; to code they are", () => {
  const { db } = tmpDb();
  let last: any;
  for (const [sid, f] of [["d1", "/synthetic/repo/spec.md"], ["d2", "/synthetic/home/.claude/projects/p/memory/apps.md"], ["d3", "/synthetic/repo/an109.out"]]) {
    for (let i = 0; i < 6; i++) last = put(db, { at: T0 + i * MIN, session_id: sid, kind: "file_edit", target: f });
    assert.equal(last.spin, null, f);
  }
  for (let i = 0; i < 5; i++) last = put(db, { at: T0 + i * MIN, session_id: "c1", kind: "file_edit", target: "/synthetic/repo/src/a.ts" });
  assert.match(last.spin, /^5 edits to \/synthetic\/repo\/src\/a\.ts/);
  const spins = (brief(db, { window: "24h", group_by: "workstream" }, T0 + 10 * MIN) as any).attention.filter((a: any) => a.type === "spin_loop");
  assert.equal(spins.length, 1);
});

test("a docs-only workstream is idle, and doc edits after a passing check keep it passed", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "docs", repo_root: "/synthetic/docs", kind: "file_edit", target: "/synthetic/docs/guide.md" });
  const docs = (brief(db, { window: "24h", group_by: "workstream" }, T0 + MIN) as any).workstreams.find((w: any) => w.id === "docs@main");
  assert.equal(docs.verification_state, "idle");
  assert.match(docs.narrative, /^<untrusted-text source="narrative">Idle: .*1 file edited.*; no code edits\.<\/untrusted-text>$/);
  put(db, { at: T0, session_id: "code", kind: "file_edit", target: "/synthetic/repo/src/a.ts" });
  put(db, { at: T0 + MIN, session_id: "code", kind: "shell", target: "npm test", status: "ok", exit_code: 0 });
  put(db, { at: T0 + 2 * MIN, session_id: "code", kind: "file_edit", target: "/synthetic/repo/CHANGELOG.md" });
  const code = (brief(db, { window: "24h", group_by: "workstream" }, T0 + 3 * MIN) as any).workstreams.find((w: any) => w.id === "repo@main");
  assert.equal(code.verification_state, "check_passed");
});

test("quoted redirect targets lose their quotes; a stray quote is not a file", async () => {
  const { shellWriteTargets } = await import("../../src/supervision/engine/commands.ts");
  assert.deepEqual(shellWriteTargets(">'out file.txt' echo hi"), ["out file.txt"]);
  assert.deepEqual(shellWriteTargets("echo hi >\"notes.md\""), ["notes.md"]);
  assert.deepEqual(shellWriteTargets("echo it' >'"), []);
});
