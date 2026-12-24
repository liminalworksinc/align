// A passing check is reported as that check and nothing more (LIM-2597): the word "verified" is never used for the
// work, a check with no result is named beside the last one that has one, and a session recorded from partway through
// says so until its transcript has filled in the start. All sessions, commands and files are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpHome, daemon, hook, T0, MIN } from "./helpers.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { verificationFor, statusFields } from "../../src/supervision/engine/status.ts";
import { plain, renderBrief } from "../../src/supervision/brief-cli.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { buildHandoff } from "../../src/supervision/engine/handoff.ts";
import { gatherUpdateFacts, renderCofounder } from "../../src/supervision/engine/updates.ts";
import { buildUiState, localDayStart } from "../../src/supervision/ui/state.ts";
import { fakeVerifier } from "./mc-support/fixtures.ts";
import { missionIdFor, seedMission, uiInput } from "./mc-support/ui-fixtures.ts";

const ws = (b: any, id = "repo@main") => b.workstreams.find((w: any) => w.id === id);
const all = { sql: "workstream_id = ?", args: ["repo@main"] };
const day = (now: number) => ({ label: "24h", from: now - 24 * 60 * MIN, to: now });
const EDIT = { kind: "file_edit", target: "/synthetic/repo/src/a.ts" } as const;

test("a narrow check that passed is named, and nothing in the brief calls the work verified", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "w", ...EDIT });
  put(db, { at: T0 + MIN, session_id: "w", kind: "shell", target: "npm run build", status: "ok", exit_code: 0 });
  const b = brief(db, { window: "24h", group_by: "workstream" }, T0 + 3 * MIN) as any;
  const w = ws(b);
  assert.equal(w.verification_state, "check_passed");
  assert.match(plain(w.narrative), /^Check passed: .*npm run build passed 2m ago, after the last edit\.$/);
  assert.equal(plain(w.projection), "npm run build passed after the last edit; working");
  for (const text of [plain(w.narrative), plain(w.projection), renderBrief(b)]) assert.doesNotMatch(text, /\bverified\b/i, text);
});

test("a check with no result is shown beside the last one that passed", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "w", ...EDIT });
  put(db, { at: T0 + MIN, session_id: "w", kind: "shell", target: "npm run build", status: "ok", exit_code: 0 });
  put(db, { at: T0 + 2 * MIN, session_id: "w", kind: "shell", target: "npm test", status: "started", call_id: "c1" });
  const now = T0 + 7 * MIN;
  const w = ws(brief(db, { window: "24h", group_by: "workstream" }, now));
  assert.equal(w.verification_state, "check_passed", "the passing check still decides the state");
  assert.match(plain(w.narrative), /npm run build passed 6m ago, after the last edit; npm test started 5m ago and Align has no result for it\.$/);
  assert.deepEqual(w.verification.no_result_for, { command: '<untrusted-text source="exec_log">npm test</untrusted-text>', started_at: new Date(T0 + 2 * MIN).toISOString(), why: "no_result" });
  // Its result arrives: nothing is left open.
  put(db, { at: T0 + 8 * MIN, session_id: "w", kind: "shell", target: "npm test", status: "ok", exit_code: 0, call_id: "c1" });
  assert.equal(verificationFor(db, all, day(T0 + 9 * MIN), T0 + 9 * MIN).open_check, null);
});

test("an open check is answered by a later run of the same check, not by another check or an earlier run", () => {
  const { db } = tmpDb();
  const open = (at: number) => verificationFor(db, all, day(at), at).open_check;
  put(db, { at: T0, session_id: "w", ...EDIT });
  put(db, { at: T0 + MIN, session_id: "w", kind: "shell", target: "npm test", status: "ok", exit_code: 0 });
  // The exit status was hidden by a pipe, so Align cannot tell how it ended.
  put(db, { at: T0 + 2 * MIN, session_id: "w", kind: "shell", target: "npm test | tee out.txt", status: "unconfirmed" });
  assert.deepEqual(open(T0 + 3 * MIN), { command: "npm test", at: T0 + 2 * MIN, why: "no_result" });
  put(db, { at: T0 + 3 * MIN, session_id: "w", kind: "shell", target: "npx eslint .", status: "ok", exit_code: 0 });
  assert.deepEqual(open(T0 + 4 * MIN), { command: "npm test", at: T0 + 2 * MIN, why: "no_result" }, "another check does not answer it");
  put(db, { at: T0 + 5 * MIN, session_id: "w", kind: "shell", target: "npm test", status: "error", exit_code: 1 });
  assert.equal(open(T0 + 6 * MIN), null, "a later run of the same check does, pass or fail");
});

test("where a mission stands names a check whose result was hidden", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "w", ...EDIT });
  put(db, { at: T0 + MIN, session_id: "w", kind: "shell", target: "npm run build", status: "ok", exit_code: 0 });
  put(db, { at: T0 + 2 * MIN, session_id: "w", kind: "shell", target: "npm test | tee out.txt", status: "unconfirmed" });
  const w = ws(brief(db, { window: "24h", group_by: "workstream" }, T0 + 3 * MIN));
  assert.equal(plain(w.projection), "npm run build passed after the last edit, no result for npm test; working");
});

test("a session recorded from partway through is told only when that falls inside the window", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "w", ...EDIT });
  const now = T0 + MIN;
  const partial = (from: number) => {
    db.prepare("UPDATE sessions SET recorded_from = ? WHERE session_id = 'w'").run(from);
    return ws(brief(db, { window: "24h", group_by: "workstream" }, now)).partial_record?.recorded_from;
  };
  assert.equal(partial(T0 - 60 * MIN), new Date(T0 - 60 * MIN).toISOString());
  assert.equal(partial(T0 - 48 * 60 * MIN), undefined, "every step of the last 24 hours is there");
});

test("an open check from before the last edit says nothing about the code now", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "w", kind: "shell", target: "npm test", status: "started", call_id: "c1" });
  put(db, { at: T0 + MIN, session_id: "w", ...EDIT });
  const now = T0 + 2 * MIN;
  assert.equal(verificationFor(db, all, day(now), now).open_check, null);
  const s = statusFields(db, all, day(now), now, 1, 1);
  assert.match(s.narrative, /no test, build or type check after the edits/);
});

test("the page, the terminal view, the handoff and the update all name the check with no result", () => {
  const { db, home } = tmpDb();
  const now = T0 + 7 * MIN;
  const id = missionIdFor("open-check");
  seedMission(db, { mission_id: id, title: "relay-refactor", repo_root: "/synthetic/repo", updated_at: now });
  put(db, { at: T0, session_id: "w", ...EDIT });
  put(db, { at: T0 + MIN, session_id: "w", kind: "shell", target: "npm run build", status: "ok", exit_code: 0 });
  put(db, { at: T0 + 2 * MIN, session_id: "w", kind: "shell", target: "npm test", status: "started", call_id: "c1" });
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = 'w'").run(id);

  const page = buildUiState(db, uiInput({ now, dayStart: localDayStart(now), verifier: fakeVerifier() }));
  const mission = page.missions.find((m) => m.id === id)!;
  assert.deepEqual([mission.verification.state, mission.verification.check, mission.verification.no_result], ["check_passed", "npm run build", "npm test"]);

  const packet = buildHandoff(db, id, now, home)!;
  assert.equal(JSON.parse(packet.json).source_verified.no_result, "npm test");
  assert.match(packet.md, /A check run since the last edit has no result Align can see; its command is in the repo_and_logs block\./);
  assert.match(packet.md, /<untrusted-text source="repo_and_logs">[\s\S]*No result for: npm test/);

  const ref = { id, title: "relay-refactor", repo_root: "/synthetic/repo", git_branch: "main", pr_number: null, ticket_id: null, status: "active", verify_cmd: null, created_at: T0 };
  const facts = gatherUpdateFacts(db, ref, { now, window: day(now), home, platform: "darwin" });
  assert.equal(facts.verification.no_result, "npm test");
  assert.match(renderCofounder(facts, now), /npm run build passed after the latest change\. Align has no result for the latest npm test run\./);
  assert.ok(facts.unresolved.some((u) => u.kind === "unfinished_check" && /^npm test started at .* and has no result Align can see$/.test(u.text)), JSON.stringify(facts.unresolved));
});

const line = (o: object) => JSON.stringify(o);
/** A Claude Code transcript: an edit and a test run, then a later edit; times are seconds after `t`. */
function transcript(session: string, t: number): string {
  const at = (s: number) => new Date(t + s * 1000).toISOString();
  const use = (s: number, id: string, name: string, input: object) =>
    line({ type: "assistant", sessionId: session, cwd: "/synthetic/repo", timestamp: at(s), message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  const result = (s: number, id: string, text: string) =>
    line({ type: "user", sessionId: session, cwd: "/synthetic/repo", timestamp: at(s), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
  return [
    line({ type: "user", sessionId: session, cwd: "/synthetic/repo", timestamp: at(0), message: { role: "user", content: "Fix the parser" } }),
    use(1, "t1", "Bash", { command: "npm test" }), result(2, "t1", "Tests: 3 passed, 3 total"),
    use(3, "t2", "Bash", { command: "git status" }), result(4, "t2", "clean"),
  ].join("\n") + "\n";
}

test("hooks that begin partway through a session say so, and its transcript fills in what came before", async () => {
  const d = await daemon();
  try {
    const db = d.ctx.db;
    const began = Date.now() - 10 * MIN;
    // The first thing Align hears from the session is a tool call, not its start.
    await hook(d.port, "claude", "PreToolUse", { session_id: "late", cwd: "/synthetic/repo", tool_name: "Bash", tool_input: { command: "npm run build" }, tool_use_id: "t3" });
    const from = (db.prepare("SELECT recorded_from FROM sessions WHERE session_id = 'late'").get() as any).recorded_from;
    assert.ok(from >= began);
    await hook(d.port, "claude", "UserPromptSubmit", { session_id: "late", cwd: "/synthetic/repo", prompt: "Go on" });
    assert.equal((db.prepare("SELECT recorded_from FROM sessions WHERE session_id = 'late'").get() as any).recorded_from, from, "it began with the first of them");
    const id = (db.prepare("SELECT workstream_id FROM sessions WHERE session_id = 'late'").get() as any).workstream_id;
    const w = ws(brief(db, { window: "24h", group_by: "workstream" }, Date.now() + 1), id);
    const text = `Align was off for part of this session: work before ${new Date(from).toISOString().slice(0, 16).replace("T", " ")} UTC is not in this record`;
    assert.ok(plain(w.narrative).includes(text), w.narrative);
    assert.deepEqual(w.partial_record, { sessions: 1, recorded_from: new Date(from).toISOString(), note: text });
    const log = await callTool({ db, home: d.home, mcp_session_id: null, now: Date.now() }, "align_exec_log", { session_id: "late" });
    const shown = JSON.parse(log.content[0].text);
    assert.equal(shown.partial_record.sessions[0].session_id, "late");

    // The transcript holds two calls from before the hooks began. They are read once, and the note goes away.
    const base = tmpHome();
    const file = path.join(base, ".claude", "projects", "-synthetic-repo", "late.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, transcript("late", began));
    const tailer = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
    tailer.poll();
    const rows = db.prepare("SELECT target, status FROM exec_events WHERE session_id = 'late' AND kind IN ('shell','git') ORDER BY ts").all() as any[];
    assert.deepEqual(rows.map((r) => [r.target, r.status]), [["npm test", "ok"], ["git status", "ok"], ["npm run build", "started"]]);
    assert.equal((db.prepare("SELECT recorded_from FROM sessions WHERE session_id = 'late'").get() as any).recorded_from, null);
    assert.equal(ws(brief(db, { window: "24h", group_by: "workstream" }, Date.now() + 1), id).partial_record, undefined);
  } finally {
    await d.close();
  }
});

test("the note stays until the log is read to its end, and for an app whose log lists no tool calls", async () => {
  const d = await daemon();
  try {
    const db = d.ctx.db, base = tmpHome();
    const from = (id: string) => (db.prepare("SELECT recorded_from FROM sessions WHERE session_id = ?").get(id) as any).recorded_from;
    const logs = { claude: path.join(base, ".claude", "projects", "-synthetic-repo", "long.jsonl"), gemini: path.join(base, ".gemini", "tmp", "synthetic", "chats", "session-synthetic-gem.jsonl") };
    for (const f of Object.values(logs)) fs.mkdirSync(path.dirname(f), { recursive: true });
    const roots = { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() };
    await hook(d.port, "claude", "PreToolUse", { session_id: "long", cwd: "/synthetic/repo", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "t9" });
    await hook(d.port, "gemini", "BeforeTool", { session_id: "gem", cwd: "/synthetic/repo", tool_name: "run_shell_command", tool_input: { command: "ls" } });
    assert.ok(from("long") > 0 && from("gem") > 0);

    // More than one look takes (512 KiB): the calls of the start are in the first part, and the rest could hold more.
    const began = Date.now() - 10 * MIN;
    const filler = line({ type: "user", sessionId: "long", cwd: "/synthetic/repo", timestamp: new Date(began + 5_000).toISOString(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: "x".repeat(4_000) }] } }) + "\n";
    fs.writeFileSync(logs.claude, transcript("long", began) + filler.repeat(200));
    fs.writeFileSync(logs.gemini, [{ sessionId: "gem", projectHash: "synthetic", startTime: new Date(began).toISOString(), kind: "main" }, { id: "m1", type: "gemini", timestamp: new Date(began + 1_000).toISOString(), model: "gemini-3.8-flash", tokens: { input: 1000, output: 100, cached: 0 } }].map(line).join("\n") + "\n");
    const tailer = new Tailer(db, roots);
    const unread = () => {
      const r = db.prepare("SELECT size, offset FROM tail_files WHERE path = ?").get(logs.claude) as { size: number; offset: number } | undefined;
      return !r || r.offset < r.size;
    };
    let partly = 0;
    for (let i = 0; i < 20 && unread(); i++) {
      tailer.poll(Date.now(), 0);
      if (unread() && db.prepare("SELECT 1 FROM tail_files WHERE path = ?").get(logs.claude)) partly++;
      if (unread()) assert.ok(from("long") > 0, "part of the log is still unread");
    }
    assert.ok(partly > 0, "the log is longer than one look");
    assert.equal(from("long"), null);
    tailer.poll();
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spend_events WHERE session_id = 'gem'").get() as any).n, 1, "the Gemini log was read");
    assert.ok(from("gem") > 0, "it says nothing about tool calls");

    // A log last written before the hooks began may still get a line from before them: it is whole a moment later.
    await hook(d.port, "claude", "PreToolUse", { session_id: "early", cwd: "/synthetic/repo", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "t8" });
    const early = path.join(path.dirname(logs.claude), "early.jsonl");
    fs.writeFileSync(early, transcript("early", began));
    fs.utimesSync(early, began / 1000, began / 1000);
    const next = new Tailer(db, roots);
    next.poll();
    assert.ok(from("early") > 0);
    next.poll(Date.now() + 10_000);
    assert.equal(from("early"), null);
  } finally {
    await d.close();
  }
});

test("a session Align saw start is never called partial; a resumed one is", async () => {
  const d = await daemon();
  try {
    const from = (id: string) => (d.ctx.db.prepare("SELECT recorded_from FROM sessions WHERE session_id = ?").get(id) as any).recorded_from;
    await hook(d.port, "claude", "SessionStart", { session_id: "fresh", cwd: "/synthetic/repo", source: "startup" });
    await hook(d.port, "claude", "UserPromptSubmit", { session_id: "fresh", cwd: "/synthetic/repo", prompt: "Fix the parser" });
    assert.equal(from("fresh"), null);
    await hook(d.port, "claude", "SessionStart", { session_id: "back", cwd: "/synthetic/repo", source: "resume" });
    assert.ok(from("back") > 0);
    // As installed: only the hook of a tool call says that completions follow, and the others count as an older set.
    const ls = { cwd: "/synthetic/repo", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "t1" };
    for (const [id, source] of [["installed", "startup"], ["installed-back", "resume"]]) {
      await hook(d.port, "claude", "SessionStart?legacy=1", { session_id: id, cwd: "/synthetic/repo", source });
      await hook(d.port, "claude", "UserPromptSubmit?legacy=1", { session_id: id, cwd: "/synthetic/repo", prompt: "Fix the parser" });
      await hook(d.port, "claude", "PreToolUse", { session_id: id, ...ls });
    }
    assert.equal(from("installed"), null);
    assert.ok(from("installed-back") > 0);
    // Compaction starts a known session again; Align has its record from the first start.
    await hook(d.port, "claude", "SessionStart", { session_id: "fresh", cwd: "/synthetic/repo", source: "compact" });
    assert.equal(from("fresh"), null);
    await hook(d.port, "claude", "SessionStart", { session_id: "squeezed", cwd: "/synthetic/repo", source: "compact" });
    assert.ok(from("squeezed") > 0, "one Align hears of only at its compaction was at work before");
    // Antigravity has no hook for a start, so the first thing heard of any session is a tool call.
    await hook(d.port, "antigravity", "PreToolUse", { conversationId: "anti", workspacePaths: ["/synthetic/repo"], toolCall: { name: "run_command", args: { CommandLine: "ls" } } });
    assert.equal(from("anti"), null);
  } finally {
    await d.close();
  }
});
