// A hooked session's record is complete: what its hooks did not deliver (the service was off, no answer came in time)
// is filled in from the log the coding app writes on this computer, each call once. SYNTHETIC logs and events.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { activityFor } from "../../src/supervision/engine/status.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { clearRepoCache } from "../../src/supervision/workstream.ts";
import { HOOK_GRACE_MS, Tailer } from "../../src/supervision/workers/tailer.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { fakeRepo, MIN, put, T0, tmpDb, tmpHome } from "./helpers.ts";

const S = 1000;
const iso = (at: number) => new Date(at).toISOString();

let made = 0;
/**
 * One synthetic session (or one more beside `of`): its hooks go to the store at a given time, its log is a file the tailer
 * reads. Each has an id of its own, because the process remembers which sessions it saw start.
 */
function session(app: "claude" | "codex" = "claude", of?: { db: Db; home: string; base: string; repo: string; tailer: Tailer }, id = `synthetic-session-${++made}`) {
  const { db, home } = of ?? tmpDb();
  const base = of?.base ?? tmpHome();
  const repo = of?.repo ?? fakeRepo("shop", "main");
  const claude = path.join(base, ".claude", "projects", "-synthetic-shop");
  const file = app === "claude" ? path.join(claude, `${id}.jsonl`) : path.join(base, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const roots = { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() };
  const s = {
    db, home, base, repo, id, file, claude, tailer: of?.tailer ?? new Tailer(db, roots),
    restart: () => (s.tailer = new Tailer(db, roots)),
    hook: (event: string, at: number, body: Record<string, unknown> = {}) =>
      handleHook(db, home, parseHookInput(app, event, { session_id: id, cwd: repo, transcript_path: file, ...body }, new Map())!, at),
    log: (rows: unknown[], to = file) => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.appendFileSync(to, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    },
    /** Every tool call stored, oldest first. */
    calls: () => (db.prepare("SELECT target, status FROM exec_events WHERE session_id = ? AND kind NOT IN ('control','steer_delivered') ORDER BY ts, event_id").all(id) as { target: string; status: string }[])
      .map((r) => `${r.target.replace(`${repo}/`, "")} ${r.status}`),
    row: () => db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(id) as any,
    open: () => (db.prepare("SELECT COUNT(*) AS n FROM open_calls WHERE session_id = ?").get(id) as { n: number }).n,
  };
  return s;
}
type S1 = ReturnType<typeof session>;

const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const line = (s: S1, at: number, type: string, content: unknown, more: Record<string, unknown> = {}) =>
  ({ type, sessionId: s.id, cwd: s.repo, gitBranch: "main", timestamp: iso(at), message: { role: type, content, ...(more.message as object) }, ...Object.fromEntries(Object.entries(more).filter(([k]) => k !== "message")) });
/** The two log lines of one call: made at `at`, answered `took` ms later. */
const call = (s: S1, id: string, tool: string, input: unknown, at: number, result: { text?: string; error?: boolean; took?: number; tool?: unknown } = {}, more: Record<string, unknown> = {}) => [
  line(s, at, "assistant", [{ type: "tool_use", id, name: tool, input }], more),
  line(s, at + (result.took ?? S), "user", [{ type: "tool_result", tool_use_id: id, content: result.text ?? "", is_error: result.error === true }], { ...more, ...(result.tool === undefined ? {} : { toolUseResult: result.tool }) }),
];
const said = (s: S1, at: number, text: string) => line(s, at, "assistant", [{ type: "text", text }], { message: { id: `m${at}`, model: "claude-opus-4-6", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } } });

test("calls made while the service was off are filled in from the log, with results, edits, commits, pushes and sends", () => {
  const s = session();
  s.hook("SessionStart", T0, { source: "startup" });
  s.hook("UserPromptSubmit", T0 + S, { prompt: "Fix the billing rounding" });
  s.hook("PreToolUse", T0 + 2 * S, { ...bash("npm test"), tool_use_id: "t1" });
  s.hook("PostToolUse", T0 + 5 * S, { ...bash("npm test"), tool_use_id: "t1", tool_response: { stdout: "Tests: 12 passed", stderr: "" } });
  // From here the service is off. The log goes on.
  s.log([
    line(s, T0 + S, "user", "Fix the billing rounding"),
    ...call(s, "t1", "Bash", { command: "npm test" }, T0 + 2 * S, { text: "Tests: 12 passed", took: 3 * S }),
    ...call(s, "t2", "Edit", { file_path: path.join(s.repo, "src/billing.ts"), old_string: "a", new_string: "b" }, T0 + MIN, { text: "The file has been updated." }),
    ...call(s, "t3", "Bash", { command: "npm test" }, T0 + 2 * MIN, { text: "Exit code 1\nTests: 7 failed, 5 passed", error: true, took: 9 * S }),
    ...call(s, "t4", "Bash", { command: "git commit -am wip" }, T0 + 3 * MIN, { text: "[main 1234567] wip" }),
    ...call(s, "t5", "Bash", { command: "git push origin HEAD:feat/unseen" }, T0 + 4 * MIN, { text: "To example.invalid:shop.git" }),
    ...call(s, "t6", "Bash", { command: "gh pr comment 77 --body done" }, T0 + 5 * MIN, { text: "https://example.invalid/pull/77" }),
    ...call(s, "t7", "Bash", { command: "npm run lint" }, T0 + 6 * MIN, { text: "The user doesn't want to proceed with this tool use. The tool use was rejected.", error: true, tool: "User rejected tool use" }),
    said(s, T0 + 7 * MIN, "Billing is done and every test passes."),
  ]);
  s.tailer.poll(T0 + 10 * MIN);
  assert.deepEqual(s.calls(), ["npm test ok", "src/billing.ts ok", "npm test error", "git commit -am wip ok", "git push origin HEAD:feat/unseen ok", "gh pr comment 77 --body done ok", "npm run lint denied"]);
  const failed = s.db.prepare("SELECT duration_ms, exit_code, is_test, verify_tail FROM exec_events WHERE session_id = ? AND call_id = 't3'").get(s.id) as any;
  assert.deepEqual({ ...failed }, { duration_ms: 9 * S, exit_code: 1, is_test: 1, verify_tail: "Exit code 1\nTests: 7 failed, 5 passed" });
  const sent = (s.db.prepare("SELECT channel, status FROM external_actions ORDER BY ts").all() as any[]).map((r) => `${r.channel} ${r.status}`);
  assert.deepEqual(sent, ["github_push sent", "github_pr sent"]);
  // The turn ended at the last reply, although no stop hook was heard, and nothing is left running.
  assert.deepEqual([s.row().status, s.row().idle_since, s.row().last_active_at, s.open()], ["idle", T0 + 7 * MIN, T0 + 6 * MIN + S, 0]);
  // Reading on, or again after a restart, adds nothing.
  s.restart().poll(T0 + 11 * MIN);
  assert.equal(s.calls().length, 7);
});

test("a result whose hook was lost finishes the call its start opened, on the branch it started on", () => {
  const s = session();
  s.hook("SessionStart", T0, { source: "startup" });
  s.hook("PreToolUse", T0 + S, { ...bash("git commit -am wip"), tool_use_id: "t1" });
  fs.writeFileSync(path.join(s.repo, ".git", "HEAD"), "ref: refs/heads/feat/next\n");
  clearRepoCache();
  s.log(call(s, "t1", "Bash", { command: "git commit -am wip" }, T0 + S, { text: "[main 1234567] wip", took: 2 * S }));
  s.tailer.poll(T0 + MIN);
  assert.deepEqual(s.calls(), ["git commit -am wip ok"]);
  assert.equal(s.open(), 0, "nothing reads as still running");
  const row = s.db.prepare("SELECT duration_ms, git_branch FROM exec_events WHERE call_id = 't1'").get() as any;
  assert.deepEqual({ ...row }, { duration_ms: 2 * S, git_branch: "main" });
});

test("a call is stored once, whichever of its hook and its log line comes first", () => {
  const s = session();
  s.hook("SessionStart", T0, { source: "startup" });
  const at = T0 + MIN;
  // The log is read before the hook is heard: the line waits, the hook comes, and its row is the one kept.
  s.log(call(s, "t1", "Bash", { command: "npm test" }, at, { text: "Tests: 3 passed" }));
  s.tailer.poll(at + 2 * S);
  assert.deepEqual(s.calls(), []);
  s.hook("PreToolUse", at + 2 * S, { ...bash("npm test"), tool_use_id: "t1" });
  s.hook("PostToolUse", at + 3 * S, { ...bash("npm test"), tool_use_id: "t1", tool_response: { stdout: "Tests: 3 passed" } });
  s.tailer.poll(at + 20 * S);
  assert.deepEqual(s.calls(), ["npm test ok"]);
  // No hook comes: the line is taken when its time is up, though the log did not grow and the service restarted.
  s.log(call(s, "t2", "Bash", { command: "npm run build" }, at + MIN, { text: "built in 2s" }));
  s.tailer.poll(at + MIN + 2 * S);
  assert.equal(s.calls().length, 1);
  s.restart().poll(at + MIN + S + HOOK_GRACE_MS);
  assert.deepEqual(s.calls(), ["npm test ok", "npm run build ok"]);
  // The hook of a call the log gave already comes last: guards still read it, and it adds no row.
  s.hook("PreToolUse", at + 2 * MIN, { ...bash("npm run build"), tool_use_id: "t2" });
  s.hook("PostToolUse", at + 2 * MIN, { ...bash("npm run build"), tool_use_id: "t2", tool_response: { stdout: "built in 2s" } });
  assert.deepEqual(s.calls(), ["npm test ok", "npm run build ok"]);
  assert.equal(s.open(), 0);
});

test("the log of a session that began after the folders were last listed is read at once", () => {
  const s = session();
  s.tailer.poll(T0);
  s.hook("SessionStart", T0 + S, { source: "startup" });
  s.tailer.poll(T0 + 2 * S); // the app has not written the file yet
  s.hook("PreToolUse", T0 + 3 * S, { ...bash("npm test"), tool_use_id: "t1" });
  s.log(call(s, "t1", "Bash", { command: "npm test" }, T0 + 3 * S, { text: "Tests: 3 failed", error: true }));
  s.tailer.poll(T0 + 10 * S);
  assert.deepEqual(s.calls(), ["npm test error"]);
});

test("hooks that send no call id are not doubled by the log", () => {
  for (const source of ["startup", "resume"]) { // a resumed one is recorded from partway through
    const s = session();
    s.hook("SessionStart", T0, { source });
    s.hook("PreToolUse", T0 + S, bash("npm test"));
    s.hook("PostToolUse", T0 + 2 * S, { ...bash("npm test"), tool_response: { stdout: "Tests: 3 passed" } });
    const before = s.calls();
    s.log(call(s, "t1", "Bash", { command: "npm test" }, T0 + S, { text: "Tests: 3 passed" }));
    s.tailer.poll(T0 + MIN);
    assert.deepEqual(s.calls(), before, source);
  }
});

test("failures from before the hooks began are in a session's record, and are no loop it is in now", () => {
  // The first hook heard is a resume, or the next prompt of a session whose computer just got Align.
  for (const [event, body] of [["SessionStart", { source: "resume" }], ["UserPromptSubmit", { prompt: "Go on" }]] as const) {
    const s = session();
    s.hook(event, T0, body);
    // At work, as it is live: these made-up times are long past, so the store took the session for an old one.
    s.db.prepare("UPDATE sessions SET status = 'active' WHERE session_id = ?").run(s.id);
    s.log([1, 2, 3, 4].flatMap((i) => call(s, `t${i}`, "Bash", { command: "npm test" }, T0 - 10 * MIN + i * 20 * S, { text: "Exit code 1\nTests: 1 failed", error: true })));
    s.tailer.poll(T0 + MIN);
    assert.deepEqual(s.calls(), Array(4).fill("npm test error"), event);
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM exec_spans WHERE is_waste = 1").get() as any).n, 0, event);
  }
});

test("a subagent's lost result is matched to its start, and its own turn end does not end the session's", () => {
  const s = session();
  s.hook("SessionStart", T0, { source: "startup" });
  s.hook("PreToolUse", T0 + S, { ...bash("npm test"), tool_use_id: "t1", agent_id: "a1b2" });
  s.log([...call(s, "t1", "Bash", { command: "npm test" }, T0 + S, { text: "Tests: 3 passed" }, { isSidechain: true, agentId: "a1b2" }), { ...said(s, T0 + 3 * S, "The tests pass in this folder."), isSidechain: true }],
    path.join(s.claude, s.id, "subagents", "agent-a1b2.jsonl"));
  s.tailer.poll(T0 + MIN);
  assert.deepEqual(s.calls(), ["npm test ok"]);
  assert.equal(s.open(), 0);
  assert.equal(s.row().status, "active");
});

test("what a session waits for is right after a time with the service off", () => {
  const s = session();
  const ask = { questions: [{ question: "Which plan first?", options: [{ label: "Basic" }, { label: "Team" }] }] };
  const waiting = () => (s.db.prepare("SELECT question_text FROM escalations WHERE session_id = ? AND status = 'open'").all(s.id) as any[]).map((r) => r.question_text);
  s.hook("SessionStart", T0, { source: "startup" });
  s.hook("PreToolUse", T0 + S, { tool_name: "AskUserQuestion", tool_input: ask, tool_use_id: "q1" });
  assert.deepEqual([s.row().status, waiting().length], ["waiting_for_input", 1]);
  // Off: the question is answered, a second one is asked and answered, and a third one is still open.
  s.log([
    ...call(s, "q1", "AskUserQuestion", ask, T0 + S, { text: "Basic", took: MIN }),
    ...call(s, "q2", "AskUserQuestion", ask, T0 + 2 * MIN, { text: "Team" }),
    ...call(s, "t1", "Bash", { command: "npm test" }, T0 + 3 * MIN, { text: "Tests: 3 passed" }),
  ]);
  s.tailer.poll(T0 + 4 * MIN);
  assert.deepEqual([s.row().status, waiting()], ["active", []]);
  s.log([call(s, "q3", "AskUserQuestion", { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] }, T0 + 5 * MIN)[0]]);
  s.tailer.poll(T0 + 6 * MIN);
  assert.deepEqual([s.row().status, waiting()], ["waiting_for_input", ["Ship it?"]]);
  // The person writes instead of choosing: the question is settled and the session works again.
  s.log([line(s, T0 + 7 * MIN, "user", "No, first check the totals")]);
  s.tailer.poll(T0 + 8 * MIN);
  assert.deepEqual([s.row().status, waiting(), s.row().latest_user_prompt], ["active", [], "No, first check the totals"]);
  // Interrupted by the person: no hook says so.
  s.log([line(s, T0 + 9 * MIN, "user", [{ type: "text", text: "[Request interrupted by user]" }])]);
  s.tailer.poll(T0 + 10 * MIN);
  // It stopped, and Align does not take it for a session it may wake: the person just told it to stop.
  assert.deepEqual([s.row().status, s.row().idle_since, activityFor(s.db, { sql: "session_id = ?", args: [s.id] }, T0 + 10 * MIN)!.state], ["active", T0 + 9 * MIN, "stopped"]);
});

test("a permission given ends the wait as soon as the tool ran", () => {
  const s = session();
  s.hook("SessionStart", T0, { source: "startup" });
  s.hook("PreToolUse", T0 + S, { ...bash("npm run deploy"), tool_use_id: "t1" });
  s.hook("Notification", T0 + 2 * S, { notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" });
  assert.equal(s.row().status, "waiting_for_input");
  s.hook("PostToolUse", T0 + MIN, { ...bash("npm run deploy"), tool_use_id: "t1", tool_response: { stdout: "ok" } });
  assert.equal(s.row().status, "active");
});

test("a command that went on in the background proves nothing when its result is read from the log", () => {
  const s = session();
  s.hook("SessionStart", T0, { source: "startup" });
  s.log([
    ...call(s, "t1", "Bash", { command: "npm test", run_in_background: true }, T0 + S, { text: "Command running in background with ID: b1", tool: { stdout: "", backgroundTaskId: "b1" } }),
    ...call(s, "t2", "Bash", { command: "npm test" }, T0 + 3 * S, { text: "Command was manually backgrounded by user with ID: b2", tool: { stdout: "", backgroundTaskId: "b2", backgroundedByUser: true } }),
  ]);
  s.tailer.poll(T0 + MIN);
  assert.deepEqual(s.calls(), ["npm test unconfirmed", "npm test unconfirmed"]);
});

test("a Codex session's log is its record: what it did while the service was off is there once, a script's own calls too", () => {
  const s = session("codex");
  // Align's Codex hooks do not report how a call ended, and say so (?legacy=1).
  const hook = (event: string, at: number, body: Record<string, unknown> = {}) =>
    handleHook(s.db, s.home, { ...parseHookInput("codex", event, { session_id: s.id, cwd: s.repo, transcript_path: s.file, ...body }, new Map())!, legacy: true }, at);
  hook("SessionStart", T0, { source: "startup" });
  hook("PreToolUse", T0 + S, { ...bash("npm test"), tool_use_id: "c1" });
  const item = (at: number, payload: unknown) => ({ timestamp: iso(at), type: "response_item", payload });
  const script = 'const a = await tools.exec_command({cmd:"npm run build"});\nconst b = await tools.exec_command({cmd:"git status"});';
  // A call made inside a script fires hooks of its own, under an id of its own.
  hook("PreToolUse", T0 + 61 * S, { ...bash("git status"), tool_use_id: "nested-1" });
  s.log([
    { timestamp: iso(T0), type: "session_meta", payload: { id: s.id, cwd: s.repo } },
    item(T0 + S, { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test" }), call_id: "c1" }),
    item(T0 + 4 * S, { type: "function_call_output", call_id: "c1", output: "Process exited with code 1\nOutput:\n2 failed" }),
    item(T0 + MIN, { type: "custom_tool_call", name: "exec", input: script, call_id: "c2" }),
    item(T0 + 65 * S, { type: "custom_tool_call_output", call_id: "c2", output: [{ type: "input_text", text: 'Script completed\n{"exit_code":0}\n{"exit_code":0}' }] }),
    { timestamp: iso(T0 + 70 * S), type: "event_msg", payload: { type: "task_complete", turn_id: "u1", last_agent_message: "Done." } },
  ]);
  s.tailer.poll(T0 + 5 * MIN);
  assert.deepEqual(s.calls().sort(), ["git status ok", "npm run build ok", "npm test error"]);
  assert.deepEqual([s.open(), s.row().status, s.row().idle_since], [0, "idle", T0 + 70 * S]);
});

test("a forked session's log begins with a copy of the first one's: its calls stay that session's, each once", () => {
  for (const marked of [true, false]) for (const source of ["fork", "resume", "startup", "off"]) {
    const s = session();
    const pushes = () => (s.db.prepare("SELECT COUNT(*) AS n FROM external_actions").get() as { n: number }).n;
    const copy = (from: S1, to: S1) => to.log(fs.readFileSync(from.file, "utf8").trim().split("\n").map((l) => ({ ...JSON.parse(l), sessionId: to.id, ...(marked ? { forkedFrom: { sessionId: from.id, messageUuid: "u" } } : {}) })));
    const limit = (x: S1, at: number, uuid: string) => ({ ...line(x, at, "assistant", [{ type: "text", text: "Limit reached" }]), uuid, isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429, quotaLimits: { status: "rejected", resetsAt: (T0 + 60 * MIN) / 1000 } });
    s.hook("SessionStart", T0, { source: "startup" });
    for (const [event, at] of [["PreToolUse", T0 + S], ["PostToolUse", T0 + 2 * S]] as const) s.hook(event, at, { ...bash("git push origin HEAD:feat/x"), tool_use_id: "a1", tool_response: { stdout: "ok" } });
    s.log([
      line(s, T0, "user", "Fix the sync"),
      ...call(s, "a1", "Bash", { command: "git push origin HEAD:feat/x" }, T0 + S, { text: "ok" }),
      // No hook brought this one, and the first session's log was not read since.
      ...call(s, "a2", "Bash", { command: "npm test" }, T0 + MIN, { text: "Exit code 1\n4 failed", error: true }),
      limit(s, T0 + 2 * MIN, "limit-1"),
    ]);
    const f = session("claude", s, "synthetic-fork");
    copy(s, f);
    const live = source !== "off";
    if (live) f.hook("SessionStart", T0 + 5 * MIN, { source });
    if (live) for (const [event, at] of [["PreToolUse", T0 + 6 * MIN], ["PostToolUse", T0 + 6 * MIN + S]] as const) f.hook(event, at, { ...bash("npm run lint"), tool_use_id: "b1", tool_response: { stdout: "ok" } });
    f.log(call(f, "b1", "Bash", { command: "npm run lint" }, T0 + 6 * MIN, { text: "ok" }));
    f.log(call(f, "b2", "Bash", { command: "npm run build" }, T0 + 7 * MIN, { text: "ok" }));
    s.tailer.poll(T0 + 10 * MIN);
    // A fork of the fork holds the calls of both.
    const g = session("claude", s, "synthetic-fork-2");
    copy(f, g);
    g.log(call(g, "d1", "Bash", { command: "git push origin HEAD:feat/y" }, T0 + 12 * MIN, { text: "ok" }));
    s.tailer.poll(T0 + 20 * MIN);
    const what = `${marked ? "marked" : "unmarked"} ${source}`;
    assert.deepEqual(s.calls(), ["git push origin HEAD:feat/x ok", "npm test error"], what);
    assert.deepEqual(f.calls(), ["npm run lint ok", "npm run build ok"], what);
    assert.deepEqual(g.calls(), ["git push origin HEAD:feat/y ok"], what);
    assert.equal(pushes(), 2, what);
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE tool_name = 'ProviderError'").get() as { n: number }).n, 1, what);
  }
});

test("an app that names a call one way in its hooks and another in its log is not doubled by the log", () => {
  const { db, home } = tmpDb();
  const base = tmpHome();
  const file = path.join(base, ".gemini", "antigravity", "brain", "synthetic-ag", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tailer = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  const said = (event: string, at: number, over: object) => handleHook(db, home, parseHookInput("antigravity", event, { conversation_id: "synthetic-ag", workspace_paths: ["/synthetic/repo"], tool_call: { id: "hook-1", name: "run_command", args: { CommandLine: "npm test", Cwd: "/synthetic/repo" } }, ...over }, new Map())!, at);
  said("PreToolUse", T0, {});
  said("PostToolUse", T0 + S, { tool_response: "3 passed" });
  fs.writeFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-3-pro", step_index: 4, input_tokens: 10, output_tokens: 5, created_at: iso(T0), tool_calls: [{ name: "run_command", args: { CommandLine: "npm test", Cwd: "/synthetic/repo" } }] }) + "\n");
  tailer.poll(T0 + MIN);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE kind = 'shell'").get() as any).n, 1);
});

test("old edits read later do not hide a newer one from the stop gate", () => {
  const { db } = tmpDb();
  const edit = (i: number, at: number) => put(db, { session_id: "g", kind: "file_edit", target: `/synthetic/repo/src/old${i}.ts`, at });
  const ran = put(db, { session_id: "g", kind: "shell", target: "npm test", at: T0 + 10 * MIN, status: "ok" });
  put(db, { session_id: "g", kind: "file_edit", target: "/synthetic/repo/src/new.ts", at: T0 + 11 * MIN });
  for (let i = 0; i < 40; i++) edit(i, T0 + i * S);
  const verdict = evaluateGate(db as Db, { session_id: "g", workstream_id: ran.workstream_id, mission_id: null, verify_cmd: "npm test", harness: "synthetic-test" }, T0 + 12 * MIN);
  assert.equal(verdict.kind, "missing", "the pass was before the last edit");
});
