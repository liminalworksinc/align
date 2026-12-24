// What a session is doing now, in the brief and the mission commands: waiting for its person, held by a usage limit,
// working, quiet, paused or stopped. "Working" ends with the turn, a usage limit stays listed until it resets or the
// session works again, and a pause gives a session back as it was. All sessions and commands are SYNTHETIC.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fakeRepo, MIN, put, T0, tmpDb } from "./helpers.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { callOff, callOn, pauseAll, resumeAll } from "../../src/supervision/engine/fleet.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { control, openEscalation } from "../../src/supervision/engine/mailbox.ts";
import { activityFor, activityText } from "../../src/supervision/engine/status.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";

const SEC = 1000;
const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX" : false };
const HOUR = 60 * MIN;
const CWD = "/synthetic/repo";
/** One hook of a Claude Code session at `at`, as align-d takes it from the installed hooks. The clock reads `at` too. */
function hook(db: Db, at: number, event: string, over: Record<string, unknown> = {}): void {
  const clock = mock.method(Date, "now", () => at);
  try {
    handleHook(db, null, parseHookInput("claude", event, { session_id: "s1", cwd: CWD, ...over }, new Map())!, at, true);
  } finally {
    clock.mock.restore();
  }
}
const bash = (db: Db, at: number, id: string, command = "ls", over: Record<string, unknown> = {}) => {
  const call = { tool_name: "Bash", tool_use_id: id, tool_input: { command }, ...over };
  hook(db, at, "PreToolUse", call);
  hook(db, at + SEC, "PostToolUse", { ...call, tool_response: { stdout: "" } });
};
const prompt = (db: Db, at: number, over: Record<string, unknown> = {}) =>
  hook(db, at, "Notification", { notification_type: "permission_prompt", message: "Claude needs your permission to use Bash", ...over });
const doing = (db: Db, now: number, session = "s1") => {
  const a = activityFor(db, { sql: "session_id = ?", args: [session] }, now);
  return a && activityText(a, now);
};
const plain = (t: unknown) => String(t).replace(/<\/?untrusted-text[^>]*>/g, "");
const clock = (at: number) => `${String(new Date(at).getHours()).padStart(2, "0")}:${String(new Date(at).getMinutes()).padStart(2, "0")}`;
/** The refusal of a usage limit: the hook says that the turn failed, the session's log says when the limit resets. */
function refuse(db: Db, at: number, resets_at: number | null, session = "s1"): void {
  hook(db, at, "StopFailure", { session_id: session, error: "rate_limit", error_details: "429 usage limit" });
  ingestEvent(db, { ts: at, session_id: session, harness: "claude-code", capture_tier: "watcher", report: true, call_id: `perr:${session}:${at}`, kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error: "rate_limit 429 quota", args: resets_at === null ? null : { resets_at } }, at + SEC);
}
const limits = (db: Db, now: number) => {
  const b = brief(db, { window: "24h", include: ["summary", "attention", "workstreams"], group_by: "workstream" }, now) as any;
  return {
    items: (b.attention as any[]).filter((a) => a.type === "quota_or_overload").map((a) => [a.session_id, a.severity, a.detail.reason, a.detail.resets_at]),
    others: (b.attention as any[]).filter((a) => a.detail.kind === "blocked_limit").length,
    held: b.summary.sessions.blocked_limited, group: b.workstreams[0]?.activity?.note, projection: plain(b.workstreams[0]?.projection),
  };
};

test("working ends with the turn, and a stopped session says since when", () => {
  const { db } = tmpDb();
  hook(db, T0, "SessionStart", { source: "startup" });
  hook(db, T0, "UserPromptSubmit", { prompt: "Synthetic: list the files" });
  bash(db, T0 + SEC, "c1");
  assert.equal(doing(db, T0 + 5 * SEC), "working");
  hook(db, T0 + 10 * SEC, "Stop");
  assert.equal(doing(db, T0 + 15 * SEC), "stopped just now");
  assert.equal(doing(db, T0 + 12 * MIN), "stopped 12 min ago");
  const b = brief(db, { window: "24h", group_by: "workstream" }, T0 + 5 * MIN) as any;
  assert.deepEqual([b.workstreams[0].activity, plain(b.workstreams[0].projection)], [{ state: "stopped", since: new Date(T0 + 10 * SEC).toISOString(), note: "stopped 5 min ago" }, "stopped 5 min ago"]);
  // The next prompt starts it again.
  hook(db, T0 + 20 * MIN, "UserPromptSubmit", { prompt: "Synthetic: once more" });
  assert.equal(doing(db, T0 + 20 * MIN + SEC), "working");
});

test("an active session with no sign for ten minutes is not called working, unless a command still runs", () => {
  const { db } = tmpDb();
  bash(db, T0, "c1");
  assert.equal(doing(db, T0 + 14 * MIN), "no sign of it for 14 min");
  hook(db, T0 + 14 * MIN, "PreToolUse", { tool_name: "Bash", tool_use_id: "c2", tool_input: { command: "npm test" } });
  assert.equal(doing(db, T0 + 29 * MIN), "working");
});

test("a session stopped by a usage limit stays listed with its reset time until the limit resets", () => {
  const { db } = tmpDb();
  const resets = T0 + 3 * HOUR;
  bash(db, T0 - MIN, "c1");
  refuse(db, T0, resets);
  const row = (severity: string) => [["s1", severity, "usage_limit", new Date(resets).toISOString()]];
  assert.deepEqual(limits(db, T0 + MIN).items, row("high"));
  for (const at of [T0 + 11 * MIN, T0 + 2 * HOUR, resets - SEC]) {
    const l = limits(db, at);
    assert.deepEqual([l.items, l.held, l.group], [row("medium"), 1, `limit until ${clock(resets)}`], new Date(at).toISOString());
    assert.match(l.projection, /limit until/);
  }
  const over = limits(db, resets + SEC);
  assert.deepEqual([over.items, over.held], [[], 0]);
  assert.equal(over.group, "stopped 3 h ago");
});

test("a limited session leaves the list when it works again; a prompt that is refused once more does not count as work", () => {
  const { db } = tmpDb();
  const resets = T0 + 3 * HOUR;
  bash(db, T0 - MIN, "c1");
  refuse(db, T0, resets);
  hook(db, T0 + 30 * MIN, "UserPromptSubmit", { prompt: "Synthetic: go on" });
  refuse(db, T0 + 30 * MIN + SEC, resets);
  assert.equal(limits(db, T0 + 50 * MIN).items.length, 1);
  // Another model, or more of the plan bought: it answers again.
  recordSpend(db, { request_key: "r1", ts: T0 + 60 * MIN, session_id: "s1", harness: "claude-code", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 10, output_tokens: 10 });
  assert.deepEqual([limits(db, T0 + 61 * MIN).items, limits(db, T0 + 61 * MIN).held], [[], 0]);
});

test("a limited session that works again at once and stops has left the list; a subagent's call that was under way does not count", () => {
  const spent = (db: Db, at: number, query_source: "main" | "subagent") =>
    recordSpend(db, { request_key: "r1", ts: at, session_id: "s1", harness: "claude-code", provider: "anthropic", model: "claude-opus-5-5", query_source, input_tokens: 10, output_tokens: 10 });
  for (const [what, after, listed] of [
    ["one more call", (db: Db) => bash(db, T0 + 8 * SEC, "c2"), 0], ["an answer without a call", (db: Db) => spent(db, T0 + 8 * SEC, "main"), 0],
    ["a subagent's call", (db: Db) => bash(db, T0 + SEC, "c2", "ls", { agent_id: "a1", agent_type: "general-purpose" }), 1], ["a subagent's answer", (db: Db) => spent(db, T0 + SEC, "subagent"), 1], ["nothing", () => {}, 1],
  ] as const) {
    const { db } = tmpDb();
    bash(db, T0 - MIN, "c1");
    refuse(db, T0, T0 + 3 * HOUR);
    after(db);
    hook(db, T0 + 12 * SEC, "Stop");
    assert.deepEqual([limits(db, T0 + 20 * MIN).items.length, limits(db, T0 + 20 * MIN).held], [listed, listed], what);
  }
});

test("a limit whose reset time no log gave is listed for the usual five hours and says that it is not known", () => {
  const { db } = tmpDb();
  bash(db, T0 - MIN, "c1");
  refuse(db, T0, null);
  const l = limits(db, T0 + 4 * HOUR);
  assert.deepEqual([l.items, l.group], [[["s1", "medium", "usage_limit", null]], "stopped by a usage limit, reset time not known"]);
  assert.deepEqual(limits(db, T0 + 5 * HOUR + MIN).items, []);
});

test("a job that Claude Code itself reports as held by a limit is one item, the one with the reset time", () => {
  const { db } = tmpDb();
  bash(db, T0 - MIN, "c1");
  refuse(db, T0, T0 + 3 * HOUR);
  const now = T0 + 40 * MIN;
  const add = db.prepare("INSERT INTO agent_blocked (session_id, workstream_id, cwd, ask, ask_kind, first_seen_at, seen_at) VALUES (?, 'repo@main', ?, 'You have hit your limit', 'limit', ?, ?)");
  add.run("s1", CWD, T0, now);
  assert.deepEqual([limits(db, now).items.length, limits(db, now).others, limits(db, now).held], [1, 0, 1]);
  add.run("another", CWD, T0, now);
  assert.deepEqual([limits(db, now).others, limits(db, now).held], [1, 2], "one that Align has no refusal of keeps its own item");
});

test("after a pause ends, a session that waited for its person waits again", () => {
  const { db } = tmpDb();
  const paused: Record<string, [() => unknown, () => unknown]> = {
    "one session": [() => control(db, null, { session_id: "s1", action: "pause" }, T0 + 2 * MIN), () => control(db, null, { session_id: "s1", action: "resume" }, T0 + 3 * MIN)],
    "every session": [() => pauseAll(db, null, T0 + 2 * MIN, "human_cli", "darwin"), () => resumeAll(db, null, T0 + 3 * MIN)],
  };
  bash(db, T0, "c1");
  prompt(db, T0 + MIN);
  const waiting = () => (brief(db, { window: "24h", include: ["summary"] }, T0 + 4 * MIN) as any).summary.sessions.waiting_for_input;
  for (const [what, [pause, resume]] of Object.entries(paused)) {
    assert.deepEqual([doing(db, T0 + 4 * MIN), waiting()], ["waiting for you", 1], `before: ${what}`);
    pause();
    assert.equal((db.prepare("SELECT status FROM sessions").get() as any).status, "paused");
    resume();
    assert.deepEqual([(db.prepare("SELECT status FROM sessions").get() as any).status, doing(db, T0 + 4 * MIN), waiting()], ["waiting_for_input", "waiting for you", 1], what);
  }
  // Asked while it was paused: it waits once the pause ends. Answered while it was paused: it is at work again.
  control(db, null, { session_id: "s1", action: "pause" }, T0 + 5 * MIN);
  bash(db, T0 + 6 * MIN, "c2");
  control(db, null, { session_id: "s1", action: "resume" }, T0 + 7 * MIN);
  assert.equal(doing(db, T0 + 8 * MIN), "working");
  control(db, null, { session_id: "s1", action: "pause" }, T0 + 9 * MIN);
  prompt(db, T0 + 10 * MIN);
  control(db, null, { session_id: "s1", action: "resume" }, T0 + 11 * MIN);
  assert.equal(doing(db, T0 + 12 * MIN), "waiting for you");
});

test("only the end of the call that asked answers a permission prompt, not a parallel call or a subagent's", () => {
  const start = (db: Db, at: number, id: string, tool_name = "Bash", over: Record<string, unknown> = {}) => {
    const call = { tool_name, tool_use_id: id, tool_input: tool_name === "Bash" ? { command: `synthetic-${id}` } : { file_path: `/synthetic/repo/${id}.ts` }, ...over };
    hook(db, at, "PreToolUse", call);
    return (end: number, event = "PostToolUse") => hook(db, end, event, { ...call, tool_response: { stdout: "" } });
  };
  const agent = { agent_id: "a1", agent_type: "general-purpose" };
  const open = (db: Db) => [doing(db, T0 + 5 * MIN), (db.prepare("SELECT COUNT(*) AS n FROM escalations WHERE status = 'open'").get() as { n: number }).n];
  for (const [what, other, tool] of [["a parallel call", {}, "Bash"], ["a subagent's call", agent, "Bash"], ["another tool", agent, "Read"]] as const) {
    const { db } = tmpDb();
    const free = start(db, T0, "free", tool, other), asks = start(db, T0 + 1, "asks");
    prompt(db, T0 + SEC);
    free(T0 + MIN);
    assert.deepEqual(open(db), ["waiting for you", 1], `${what} ended`);
    bash(db, T0 + 2 * MIN, "later", "ls", agent);
    assert.deepEqual(open(db), ["waiting for you", 1], "nor does a call that began after it");
    asks(T0 + 3 * MIN);
    assert.deepEqual(open(db), ["working", 0], "the call that asked went on");
  }
  // A prompt names the tool as the app shows it. Another tool's call that still runs keeps no prompt open.
  for (const [message, tool] of [["Claude needs your permission to use Fetch", "WebFetch"], ["Claude needs your permission to use shop - pay_now (MCP)", "mcp__shop__pay_now"]] as const) {
    const { db } = tmpDb();
    start(db, T0, "long", "Bash", agent);
    const asks = start(db, T0 + 1, "asks", tool, { tool_input: { url: "https://example.invalid" } });
    prompt(db, T0 + SEC, { message });
    asks(T0 + 2 * SEC, "PostToolUseFailure");
    assert.deepEqual(open(db), ["working", 0], message);
  }
  // The turn ended, so its prompt is off the screen, but one of a subagent that runs on is not.
  for (const [over, left] of [[{}, ["stopped 3 min ago", 0]], [agent, ["waiting for you", 1]]] as const) {
    const { db } = tmpDb();
    start(db, T0, "asks", "Bash", over);
    prompt(db, T0 + SEC);
    hook(db, T0 + 2 * MIN, "Stop");
    assert.deepEqual(open(db), left);
  }
});

test("a question an agent asks for its person is not answered by the end of the call that asked it", () => {
  const { db } = tmpDb();
  bash(db, T0, "c1");
  openEscalation(db, { session_id: "s1", harness: "claude-code", workstream_id: "repo@main", kind: "permission_block", question: "An agent session asks you to loosen a lock." }, T0 + MIN);
  bash(db, T0 + MIN, "c2");
  assert.equal(doing(db, T0 + 2 * MIN), "waiting for you");
  hook(db, T0 + 3 * MIN, "UserPromptSubmit", { prompt: "Synthetic: go on" });
  assert.equal(doing(db, T0 + 3 * MIN + SEC), "working");
});

test("a call that ends gives back the sessions it paused, and one whose turn ended meanwhile is not called working", () => {
  const { db } = tmpDb();
  put(db, { session_id: "s1", harness: "claude-code", repo_root: CWD, kind: "shell", target: "docker pull synthetic/image", at: T0, status: "started", call_id: "c1" });
  prompt(db, T0 + SEC);
  put(db, { session_id: "s2", harness: "claude-code", repo_root: CWD, kind: "shell", target: "docker pull synthetic/other", at: T0 });
  callOn(db, null, T0 + MIN, "human_cli", "darwin");
  const status = () => Object.fromEntries((db.prepare("SELECT session_id, status FROM sessions").all() as any[]).map((r) => [r.session_id, r.status]));
  assert.equal(status().s2, "paused");
  const wentIdle = (at: number) => ((brief(db, { window: "24h", viewer: "v" }, at) as any).since_last_brief?.went_idle ?? []).map((s: any) => s.session_id);
  wentIdle(T0 + 90 * SEC);
  hook(db, T0 + 2 * MIN, "Stop", { session_id: "s2" });
  assert.deepEqual([doing(db, T0 + 3 * MIN, "s2"), wentIdle(T0 + 3 * MIN)], ["paused", []]);
  callOff(db, null, T0 + 5 * MIN);
  assert.deepEqual([doing(db, T0 + 6 * MIN, "s1"), doing(db, T0 + 6 * MIN, "s2")], ["waiting for you", "stopped 4 min ago"]);
  hook(db, T0 + 7 * MIN, "UserPromptSubmit", { session_id: "s2", prompt: "Synthetic: go on" });
  assert.equal(doing(db, T0 + 8 * MIN, "s2"), "working");
});

test("align mission list and show say what the sessions are doing now, and nothing of the kind while the service is off", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-now-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const d = await startDaemon({ home: sup, workers: false, privateSocket: true, wake: null });
  const now = Date.now(), cwd = fakeRepo("shop", "main");
  bash(d.ctx.db, now - 13 * MIN, "c1", "ls", { cwd });
  hook(d.ctx.db, now - 12 * MIN, "Stop", { cwd });
  const id = (d.ctx.db.prepare("SELECT mission_id FROM sessions").get() as any).mission_id as string;
  const run = async (...argv: string[]) => {
    let out = "";
    await mcCommand("mission", argv, { ALIGN_HOME: sup, HOME: root }, { out: (x) => (out += x), err: () => {} });
    return out;
  };
  try {
    assert.match(await run("list"), /last activity .* \(12 minutes ago\); now: stopped 12 min ago\n/);
    assert.match(await run("show", id), /\n {2}now: stopped 12 min ago\n/);
    assert.equal(JSON.parse(await run("show", id, "--json")).mission.activity.state, "stopped");
  } finally {
    await d.close();
  }
  for (const argv of [["list"], ["show", id]]) assert.doesNotMatch(await run(...argv), /now: /);
});
