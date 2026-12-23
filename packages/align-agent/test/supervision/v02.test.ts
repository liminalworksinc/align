// Align v0.2 acceptance tests. All sessions, prompts, files, keys and API responses are SYNTHETIC; external APIs and
// processes are mocked (no network or harness process is ever started here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpHome, daemon, hook, request, T0, MIN } from "./helpers.ts";
import { brief, sinceLastBrief } from "../../src/supervision/engine/brief.ts";
import { outcomeTail, parseCommit } from "../../src/supervision/engine/outcomes.ts";
import { cleanPrompt, recordPrompt, ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import { promoteToAsset, detectorConfig } from "../../src/supervision/engine/detectors.ts";
import {
  autoClassify, getProject, warmCommonRoots, groupByRepoName, renameProject, setAutoClassify,
  bind, classifierConfig, classifyDeterministic, classifyPass, classifyWithApi, createProject, listProjects, matchPrefix, merge, resolveKey, unclassified,
  type HttpPost,
} from "../../src/supervision/engine/projects.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { LISTED, SUPERVISOR_TOOL_NAMES, WORKER_TOOL_NAMES } from "../../src/supervision/mcp/listed.ts";
import { agentActivity, findOnPath, pushMessage, realWakeDeps, withWakePath, type WakeDeps } from "../../src/supervision/engine/wake.ts";
import { install, uninstall } from "../../src/supervision/install/install.ts";
import { serviceFile } from "../../src/supervision/install/service.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";

const ws = (b: any, id: string) => b.workstreams.find((w: any) => w.id === id);
const bash = (session: string, id: string, command: string, stdout: string, failure = false) => [
  hook as any,
  { session_id: session, cwd: "/synthetic/repo", tool_name: "Bash", tool_use_id: id, tool_input: { command }, tool_response: failure ? undefined : { stdout, stderr: "" }, ...(failure ? { error: stdout } : {}) },
];

// ---- 1. Outcomes ---------------------------------------------------------------------------------------------------

test("outcome tails pick the summary line, scrub secrets and stay <= 240 chars", () => {
  assert.equal(outcomeTail("compiling...\nlots of noise\n\n 102 passed, 0 failed in 3.1s\n"), "lots of noise | 102 passed, 0 failed in 3.1s");
  const key = "sk-ant-" + "q".repeat(40);
  const t = outcomeTail(`AssertionError: expected token ${key} to equal x\n`)!;
  assert.ok(!t.includes(key) && t.includes("[REDACTED]"));
  assert.ok(outcomeTail("x".repeat(5000))!.length <= 240);
  const c = parseCommit("[main dd7953b] Parse quoted redirect targets\n 3 files changed, 15 insertions(+), 5 deletions(-)\n", T0)!;
  assert.deepEqual([c.branch, c.sha, c.subject, c.stat], ["main", "dd7953b", "Parse quoted redirect targets", "3 files changed, 15 insertions(+), 5 deletions(-)"]);
});

test("hooks record outcome tails, commit milestones and the failure onset; brief and narrative surface them", async () => {
  const d = await daemon();
  try {
    const call = async (id: string, command: string, out: string, fail = false) => {
      await hook(d.port, "claude", "PreToolUse", { session_id: "o1", cwd: "/synthetic/repo", tool_name: "Bash", tool_use_id: id, tool_input: { command } });
      await hook(d.port, "claude", fail ? "PostToolUseFailure" : "PostToolUse", { session_id: "o1", cwd: "/synthetic/repo", tool_name: "Bash", tool_use_id: id, tool_input: { command }, tool_response: { stdout: out, stderr: "" }, ...(fail ? { error: "Exit code 1" } : {}) });
    };
    await call("a", "npm test", "FAIL src/a.test.ts\n  1 failed, 4 passed", true);
    await call("b", "npm test", "FAIL again\n  1 failed, 4 passed", true);
    const onset = (d.ctx.db.prepare("SELECT event_id FROM exec_events WHERE call_id = 'a' AND status = 'error'").get() as any).event_id;
    const span = d.ctx.db.prepare("SELECT failure_onset_event_id, outcome_tail FROM exec_spans").get() as any;
    assert.equal(span.failure_onset_event_id, onset);
    assert.equal(span.outcome_tail, "FAIL again | 1 failed, 4 passed");
    let w = ws(brief(d.ctx.db, { window: "2h", group_by: "workstream" }), "repo@nogit");
    assert.equal(w.recent_spans[0].failure_onset_event_id, onset);
    assert.match(w.recent_spans[0].outcome_tail, /1 failed, 4 passed/);
    await call("c", 'git commit -m "Fix rounding"', "[main abc1234] Fix rounding\n 1 file changed, 2 insertions(+)");
    w = ws(brief(d.ctx.db, { window: "2h", group_by: "workstream" }), "repo@nogit");
    assert.deepEqual(w.recent_spans[0].git_milestones.map((m: any) => m.sha), ["abc1234"]);
    assert.match(w.narrative, /committed abc1234 "Fix rounding"\.<\/untrusted-text>$/);
  } finally {
    await d.close();
  }
});

test("since_last_brief: nothing on the first call, then only what changed, then nothing again", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  assert.equal(sinceLastBrief(db, "viewer-a", T0 + MIN), null);
  ingestEvent(db, { ts: T0 + 2 * MIN, session_id: "s1", harness: "synthetic-test", repo_root: "/synthetic/repo", git_branch: "main", kind: "git", target: "git commit -m x", status: "ok", output: "[main 1234567] Ship it\n 1 file changed" }, T0 + 2 * MIN);
  const d1 = sinceLastBrief(db, "viewer-a", T0 + 3 * MIN) as any;
  assert.equal(d1.commits.length, 1);
  assert.equal(d1.commits[0].sha, "1234567");
  assert.equal(sinceLastBrief(db, "viewer-a", T0 + 4 * MIN), null);
  // Watermarks are per viewer.
  assert.equal(sinceLastBrief(db, "viewer-b", T0 + 4 * MIN), null);
  const b = brief(db, { window: "24h", viewer: "viewer-c" }, T0 + 5 * MIN) as any;
  assert.equal(b.since_last_brief, undefined);
});

// ---- 2. Dual intent + promote to asset -----------------------------------------------------------------------------

test("session_goal is the first genuine prompt; check-ins never become intent; latest_pivot shows when distinct", () => {
  assert.equal(cleanPrompt("This is a check-in, not a completion. Keep going."), null);
  assert.equal(cleanPrompt("Goal check-in: are you on track?"), null);
  assert.equal(cleanPrompt("<bash-stdout>ok</bash-stdout>"), null);
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "g1", kind: "file_edit", target: "/synthetic/repo/a.ts" });
  recordPrompt(db, "g1", "Build the importer", T0);
  recordPrompt(db, "g1", "This is a check-in, not a completion.", T0 + MIN);
  recordPrompt(db, "g1", "Now add retries", T0 + 2 * MIN);
  const s = db.prepare("SELECT session_goal, latest_user_prompt FROM sessions WHERE session_id = 'g1'").get() as any;
  assert.deepEqual({ ...s }, { session_goal: "Build the importer", latest_user_prompt: "Now add retries" });
  const w = ws(brief(db, { window: "24h", group_by: "workstream" }, T0 + 3 * MIN), "repo@main");
  assert.match(w.session_goal, /Build the importer/);
  assert.match(w.latest_pivot, /Now add retries/);
});

test("promote_to_asset: two mid-turn corrections, or four steers, to one project within 7 days (escalation answers excluded)", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "p1" });
  put(db, { at: T0, session_id: "p2", repo_root: "/synthetic/other" });
  const deliver = (id: string) => db.prepare("UPDATE mailbox_messages SET status = 'delivered', delivered_at = ? WHERE message_id = ?").run(T0 + MIN, id);
  const send = (session: string, mode: any, msg: string) => deliver(steer(db, { target: { session_id: session }, mode, message: msg, force: true }, T0).messages[0].message_id);
  // Two planned hand-offs (next-step specs) are not a recurring correction.
  send("p2", "next_turn", "Step 5: build the parser");
  send("p2", "next_turn", "Step 6: wire the parser");
  for (const msg of ["Use the shared logger", "Use the shared logger, again"]) send("p1", "mid_turn_advisory", msg);
  let items = promoteToAsset(db, T0 + 2 * MIN, detectorConfig());
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].severity, items[0].detail.steers_7d], ["low", 2]);
  send("p2", "next_turn", "Step 7");
  send("p2", "stop_gate", "Step 8");
  items = promoteToAsset(db, T0 + 2 * MIN, detectorConfig());
  assert.equal(items.length, 2);
});

// ---- 3. Projects ---------------------------------------------------------------------------------------------------

function gitRepoWithWorktree() {
  const base = tmpHome();
  const main = path.join(base, "proj");
  fs.mkdirSync(main);
  const g = (...a: string[]) => execFileSync("git", ["-C", main, ...a], { stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(main, "f"), "x");
  g("add", "f");
  g("commit", "-q", "-m", "init");
  const wt = path.join(base, "proj.worktrees", "feat");
  g("worktree", "add", "-q", "-b", "feat", wt);
  return { main: fs.realpathSync(main), wt: fs.realpathSync(wt) };
}

test("step 1: bindings, git common dir (worktrees inherit the main repo's project) and prefix rules", async () => {
  const { db } = tmpDb();
  const { main, wt } = gitRepoWithWorktree();
  ingestEvent(db, { session_id: "m", harness: "synthetic-test", cwd: main, kind: "file_read", target: "f", status: "ok", ts: T0 }, T0);
  ingestEvent(db, { session_id: "w", harness: "synthetic-test", cwd: wt, kind: "file_read", target: "f", status: "ok", ts: T0 }, T0);
  await warmCommonRoots(db, ["proj@main", "feat@feat"]);
  createProject(db, { project_id: "proj", label: "Proj", description: "Synthetic project", workstream_ids: ["proj@main"] }, "human", T0);
  assert.deepEqual(JSON.parse((db.prepare("SELECT path_prefixes_json FROM projects").get() as any).path_prefixes_json), [main]);
  assert.deepEqual(classifyDeterministic(db, "feat@feat", T0), { project_id: "proj", source: "git_common_dir" });
  assert.equal(matchPrefix(["/a/b"], ["/a/b/c"]), null); // exact roots never swallow subfolders
  assert.equal(matchPrefix(["/a/b/"], ["/a/b/c"]), "/a/b/");
});

function mockApi(answers: { decision?: any; mint?: any; status?: number }) {
  const calls: { url: string; body: any; headers: Record<string, string> }[] = [];
  const post: HttpPost = async (url, body, headers) => {
    calls.push({ url, body, headers });
    if (url.endsWith("/decisions")) return { status: answers.status ?? 200, json: { model: "gpt-6-luna", answers: [answers.decision], usage: { input_tokens: 300, output_tokens: 0 } } };
    return { status: answers.status ?? 200, json: { output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(answers.mint) }] }], usage: { input_tokens: 350, output_tokens: 40 } } };
  };
  return { post, calls };
}

function apiEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keyFile = path.join(home, "synthetic-key");
  fs.writeFileSync(keyFile, "synthetic-not-a-real-key\n", { mode: 0o600 });
  return { HOME: home, ALIGN_OPENAI_KEY_FILE: keyFile, ALIGN_OPENAI_BASE_URL: "https://api.synthetic.test/v1", ...extra };
}

test("step 2: the Decisions API picks an existing project (choices as {value, description}, confidence >= 0.75)", async () => {
  const { db, home } = tmpDb();
  put(db, { at: Date.now(), session_id: "s", repo_root: "/synthetic/web", git_branch: "main" });
  createProject(db, { project_id: "web", label: "Web", description: "The marketing site" }, "human");
  const api = mockApi({ decision: { type: "choice", name: "project", choice: "web", confidence: 0.91 } });
  const r = await classifyWithApi(db, "web@main", classifierConfig(apiEnv(home), api.post));
  assert.deepEqual([r.outcome, r.project_id], ["bound", "web"]);
  const body = api.calls[0].body;
  assert.equal(api.calls[0].url, "https://api.synthetic.test/v1/decisions");
  assert.equal(body.model, "gpt-6-luna");
  assert.deepEqual(body.questions[0].choices.map((c: any) => c.value), ["web", "__NEW__"]);
  assert.ok(body.input.length <= 1500);
  assert.equal(api.calls[0].headers.authorization, "Bearer synthetic-not-a-real-key");
  const spend = db.prepare("SELECT harness, model, query_source, pricing_basis, cost_micros FROM spend_events WHERE harness = 'align-classifier'").get() as any;
  assert.deepEqual({ ...spend }, { harness: "align-classifier", model: "gpt-6-luna-decisions", query_source: "auxiliary", pricing_basis: "estimated", cost_micros: 30 }); // 300 input tokens at $0.10/MTok
  // The key is used in memory only.
  const dump = JSON.stringify(db.prepare("SELECT * FROM spend_events").all()) + JSON.stringify(db.prepare("SELECT * FROM classifier_calls").all());
  assert.ok(!dump.includes("synthetic-not-a-real-key"));
});

test("step 3: __NEW__ (or low confidence) mints through the Responses API; the anti-duplication guard reuses a match", async () => {
  const { db, home } = tmpDb();
  const now = Date.now();
  put(db, { at: now, session_id: "a", repo_root: "/synthetic/trinity", git_branch: "main" });
  put(db, { at: now, session_id: "b", repo_root: "/synthetic/sched", git_branch: "main" });
  createProject(db, { project_id: "web", label: "Web", description: "The marketing site" }, "human", now);
  const mint = mockApi({ decision: { type: "choice", choice: "__NEW__", confidence: 0.88 }, mint: { project_id: "trinity", label: "Trinity", description: "GPU scheduler research" } });
  const r = await classifyWithApi(db, "trinity@main", classifierConfig(apiEnv(home), mint.post), now);
  assert.deepEqual([r.outcome, r.project_id], ["minted", "trinity"]);
  const responses = mint.calls.find((c) => c.url.endsWith("/responses"))!.body;
  assert.equal(responses.max_output_tokens, 300);
  assert.deepEqual([responses.text.format.type, responses.text.format.strict], ["json_schema", true]);
  // Low confidence on "trinity", then the mint names Trinity again: not bound (the decision step was unsure about it).
  const low = mockApi({ decision: { type: "choice", choice: "trinity", confidence: 0.4 }, mint: { project_id: "trinity-scheduler", label: "Trinity", description: "dup" } });
  const r2 = await classifyWithApi(db, "sched@main", classifierConfig(apiEnv(home), low.post), now);
  assert.equal(r2.outcome, "skipped");
  assert.match(r2.detail!, /below 0.75/);
  // __NEW__ whose mint matches a different existing project's label: the anti-duplication guard binds to it.
  const dup = mockApi({ decision: { type: "choice", choice: "__NEW__", confidence: 0.9 }, mint: { project_id: "the-web", label: "Web", description: "dup" } });
  const r3 = await classifyWithApi(db, "sched@main", classifierConfig(apiEnv(home), dup.post), now);
  assert.deepEqual([r3.outcome, r3.project_id], ["bound", "web"]);
  assert.deepEqual(listProjects(db).map((p) => p.project_id).sort(), ["trinity", "web"]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spend_events WHERE harness = 'align-classifier'").get() as any).n, 6);
});

test("merge re-binds workstreams and unions prefixes", () => {
  const { db } = tmpDb();
  createProject(db, { project_id: "a", label: "A", description: "a", path_prefixes: ["/x/a/"] }, "human");
  createProject(db, { project_id: "b", label: "B", description: "b", path_prefixes: ["/y/b/"] }, "human");
  put(db, { session_id: "s", repo_root: "/synthetic/a", git_branch: "main" });
  bind(db, "a@main", "a", "human", 1);
  assert.equal(merge(db, "a", "b").rebound, 1);
  assert.equal((db.prepare("SELECT project_id FROM workstream_projects").get() as any).project_id, "b");
  assert.deepEqual(listProjects(db).map((p) => [p.project_id, p.path_prefixes.sort()]), [["b", ["/synthetic/a", "/x/a/", "/y/b/"]]]);
});

test("envelope: 30 calls/day cap, 24h cooldown after an error, and no key means no calls", async () => {
  const { db, home } = tmpDb();
  const now = Date.now();
  put(db, { at: now, session_id: "s", repo_root: "/synthetic/q", git_branch: "main" });
  const failing = mockApi({ status: 500 });
  const r = await classifyWithApi(db, "q@main", classifierConfig(apiEnv(home), failing.post), now);
  assert.equal(r.outcome, "cooldown");
  const again = await classifyWithApi(db, "q@main", classifierConfig(apiEnv(home), failing.post), now + MIN);
  assert.deepEqual([again.outcome, again.detail], ["skipped", "cooldown"]);
  assert.equal(failing.calls.length, 1);
  for (let i = 0; i < 30; i++) db.prepare("INSERT INTO classifier_calls (ts, workstream_id, kind, outcome) VALUES (?,?,?,?)").run(now, "x", "decision", "x");
  db.prepare("DELETE FROM classifier_cooldowns").run();
  const capped = await classifyWithApi(db, "q@main", classifierConfig(apiEnv(home), failing.post), now + MIN);
  assert.deepEqual([capped.outcome, capped.detail], ["skipped", "daily cap"]);
  assert.equal(resolveKey({ HOME: tmpHome() }), null);
  setAutoClassify(db, true);
  const nokey = await classifyPass(db, classifierConfig({ HOME: tmpHome() }, failing.post), now);
  assert.equal(nokey.api, null);
  assert.equal(failing.calls.length, 1);
  assert.equal((db.prepare("SELECT source FROM workstream_projects WHERE workstream_id = 'q@main'").get() as any).source, "repo_name");
});

test("zero-key fallback: brief lists unclassified workstreams; projects group by default; spend groups by project", async () => {
  const { db } = tmpDb();
  const now = Date.now();
  put(db, { at: now - MIN, session_id: "u", repo_root: "/synthetic/alpha", git_branch: "main", kind: "file_edit", target: "/synthetic/alpha/a.ts" });
  put(db, { at: now - MIN, session_id: "v", repo_root: "/synthetic/beta", git_branch: "main", kind: "file_edit", target: "/synthetic/beta/b.ts" });
  let b = brief(db, { window: "2h" }, now) as any;
  assert.equal(b.group_by, "project");
  assert.deepEqual(b.workstreams.map((w: any) => w.id), ["unclassified"]);
  assert.deepEqual(b.unclassified_workstreams.sort(), ["alpha@main", "beta@main"]);
  const ctx = { db, home: null, mcp_session_id: null, now };
  const created = await callTool(ctx, "align_project", { action: "create", project_id: "alpha", label: "Alpha", description: "Synthetic alpha", workstream_ids: ["alpha@main"] });
  assert.equal(created.isError, undefined);
  b = brief(db, { window: "2h" }, now) as any;
  const alpha = ws(b, "alpha");
  assert.deepEqual([alpha.label, alpha.workstreams], ['<untrusted-text source="label">Alpha</untrusted-text>', ["alpha@main"]]);
  assert.deepEqual(b.unclassified_workstreams, ["beta@main"]);
  db.prepare("INSERT INTO spend_events (request_key, ts, session_id, harness, workstream_id, provider, model, query_source, input_tokens, cost_micros, pricing_basis) VALUES ('r', ?, 'u', 'h', 'alpha@main', 'p', 'm', 'main', 5, 10, 'estimated')").run(now - MIN);
  const spend = JSON.parse((await callTool(ctx, "align_spend", { window: "2h", group_by: "project" })).content[0].text);
  assert.deepEqual(spend.groups.map((g: any) => g.key), ["alpha"]);
  assert.equal(unclassified(db, now).length, 1);
});

// ---- 4. Token architecture -----------------------------------------------------------------------------------------

test("default MCP tools/list is supervisor-only and <= 4,400 bytes; ?role=worker lists only check-in tools", async () => {
  const d = await daemon();
  try {
    const list = async (p: string) => {
      const init = await request(d.port, "POST", p, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      const r = await request(d.port, "POST", p, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": init.headers["mcp-session-id"] as string });
      return { names: r.json.result.tools.map((t: any) => t.name), bytes: Buffer.byteLength(JSON.stringify(r.json.result)) };
    };
    const sup = await list("/mcp");
    assert.deepEqual(sup.names, SUPERVISOR_TOOL_NAMES);
    assert.ok(!sup.names.includes("align_checkin") && !sup.names.includes("align_ask"));
    assert.ok(sup.bytes <= 4400, `${sup.bytes} bytes`);
    const wk = await list("/mcp?role=worker");
    assert.deepEqual(wk.names, WORKER_TOOL_NAMES);
    assert.ok(Object.keys(LISTED).length === SUPERVISOR_TOOL_NAMES.length + WORKER_TOOL_NAMES.length);
  } finally {
    await d.close();
  }
});

test("KV-cache invariant: normal hook calls emit nothing (empty stdout or {}) and never change exit codes", async () => {
  const d = await daemon();
  try {
    const empty = (o: any, h: string, e: string) => assert.ok(o.exit_code === 0 && (o.stdout === "" || o.stdout === "{}"), `${h}/${e} emitted ${JSON.stringify(o.stdout)}`);
    const base = { cwd: "/synthetic/repo" };
    for (const [h, sid] of [["claude", "session_id"], ["codex", "session_id"]] as const) {
      const id = { [sid]: `kv-${h}`, ...base };
      empty(await hook(d.port, h, "SessionStart", id), h, "SessionStart");
      empty(await hook(d.port, h, "UserPromptSubmit", { ...id, prompt: "go" }), h, "UserPromptSubmit");
      empty(await hook(d.port, h, "PreToolUse", { ...id, tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/synthetic/repo/a" } }), h, "PreToolUse");
      empty(await hook(d.port, h, "PostToolUse", { ...id, tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/synthetic/repo/a" }, tool_response: { content: "x" } }), h, "PostToolUse");
      empty(await hook(d.port, h, "Stop", { ...id, stop_hook_active: false }), h, "Stop");
    }
    for (const e of ["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "Stop"]) empty(await hook(d.port, "antigravity", e, { conversationId: "kv-ag", toolName: "view_file", toolInput: {} }), "antigravity", e);
    empty(await hook(d.port, "opencode", "SystemTransform", { session_id: "kv-oc", system: ["synthetic system"] }), "opencode", "SystemTransform");
  } finally {
    await d.close();
  }
});

test("align_exec_log: 25 rows by default, 300-char fields, <= 12,000 chars with failures kept first", async () => {
  const { db } = tmpDb();
  for (let i = 0; i < 60; i++) put(db, { at: T0 + i * 1000, kind: "shell", target: `echo ${"y".repeat(900)} ${i}`, args: { command: "z".repeat(3000) }, status: i === 5 ? "error" : "ok", error: i === 5 ? "boom ".repeat(200) : undefined });
  const ctx = { db, home: null, mcp_session_id: null, now: T0 + 2 * 3600_000 };
  const r = await callTool(ctx, "align_exec_log", {});
  assert.ok(r.content[0].text.length <= 12_000, `${r.content[0].text.length}`);
  const data = JSON.parse(r.content[0].text);
  assert.ok(data.events.length <= 25);
  for (const e of data.events) for (const f of ["target", "args", "error_summary"]) if (e[f]) assert.ok(e[f].length <= 300 + 60, `${f} ${e[f].length}`);
  const all = JSON.parse((await callTool(ctx, "align_exec_log", { limit: 100 })).content[0].text);
  assert.ok(all.omitted_for_budget > 0);
  assert.ok(all.events.some((e: any) => e.status === "error"), "the failing row survives the budget");
});

test("install writes Codex enabled_tools and Claude crossSessionInbound, and uninstall restores", () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"theme": "dark"}');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ALIGN_NO_SERVICE: "1" };
  for (const k of ["ALIGN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete env[k];
  install({ env, distDir: path.resolve("dist/supervision"), only: ["claude", "codex"], service: false });
  const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(toml, /enabled_tools = \["align_brief", "align_exec_log", .*"align_project"\]/);
  assert.ok(!toml.includes("align_checkin"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).crossSessionInbound, "accept");
  const svc = serviceFile(home);
  let pathValue: string | undefined;
  if (svc.kind === "launchd" && svc.file) {
    const plist = fs.readFileSync(svc.file, "utf8");
    assert.match(plist, /<key>ALIGN_WAKE<\/key>\s*<string>1<\/string>/);
    pathValue = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  } else if (svc.kind === "systemd" && svc.file) {
    const unit = fs.readFileSync(svc.file, "utf8");
    assert.match(unit, /^Environment="ALIGN_WAKE=1"$/m);
    pathValue = /^Environment="PATH=(.*)"$/m.exec(unit)?.[1];
  }
  if (svc.kind !== "none") {
    assert.ok(pathValue, "the service includes a PATH for harness CLIs");
    for (const dir of [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]) {
      assert.ok(pathValue.split(path.delimiter).includes(dir), dir);
    }
  }
  uninstall({ env, purge: true, unloadService: false });
  assert.equal(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"), '{"theme": "dark"}');
  // A stricter user choice is kept.
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"crossSessionInbound": "refuse"}');
  const r = install({ env, distDir: path.resolve("dist/supervision"), only: ["claude"], service: false });
  assert.match(r.warnings.join(" "), /crossSessionInbound to "refuse"; kept it/);
  uninstall({ env, purge: true, unloadService: false });
});

// ---- 5. Active push delivery ladder ----------------------------------------------------------------------------------

function mockWake(opts: { agents?: unknown[]; relay?: string; queueCode?: number; startOk?: boolean; postStatus?: number } = {}) {
  const runs: { cmd: string; args: string[] }[] = [];
  const starts: { cmd: string; args: string[]; cwd?: string | null }[] = [];
  const posts: { url: string; body: any }[] = [];
  const deps: WakeDeps = {
    env: {},
    run: async (cmd, args) => {
      runs.push({ cmd, args });
      if (cmd === "claude" && args[0] === "agents") return { code: 0, stdout: JSON.stringify(opts.agents ?? []), stderr: "" };
      if (cmd === "claude" && args[0] === "-p") return { code: 0, stdout: JSON.stringify({ result: opts.relay ?? "SENT", usage: { input_tokens: 900, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }), stderr: "" };
      if (cmd === "codex") return { code: opts.queueCode ?? 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
    start: async (cmd, args, o) => (starts.push({ cmd, args, cwd: o.cwd }), { ok: opts.startOk ?? true, note: "running" }),
    post: async (url, body) => (posts.push({ url, body }), { status: opts.postStatus ?? 200 }),
  };
  return { deps, runs, starts, posts };
}

function pending(db: any, session: string, harness: string, status: string, extra: Record<string, unknown> = {}) {
  put(db, { at: Date.now(), session_id: session, harness, cwd: "/synthetic/repo" });
  db.prepare("UPDATE sessions SET status = ?, wake_url = ? WHERE session_id = ?").run(status, (extra.wake_url as string) ?? null, session);
  return steer(db, { target: { session_id: session }, mode: "next_turn", message: "Please rebase on main.", force: true }).messages[0];
}

test("Claude Code: busy queues; idle live session relays through SendMessage (self-metered); exited resumes", async () => {
  const { db } = tmpDb();
  const busy = pending(db, "c-busy", "claude-code", "active");
  let w = mockWake({ agents: [{ sessionId: "c-busy", status: "busy", kind: "interactive", name: "repo-ab" }] });
  assert.equal((await pushMessage(db, busy, w.deps)).delivery_state, "queued_for_busy_turn");
  assert.equal(w.runs.filter((r) => r.args[0] === "-p").length, 0);

  const idle = pending(db, "c-idle", "claude-code", "idle");
  w = mockWake({ agents: [{ sessionId: "c-idle", status: "idle", kind: "interactive", name: "repo-cd" }] });
  const r = await pushMessage(db, idle, w.deps);
  assert.deepEqual([r.delivery_state, r.delivery_channel], ["pushed_live", "claude:send_message"]);
  const relay = w.runs.find((x) => x.args[0] === "-p")!.args;
  assert.ok(relay.includes("--no-session-persistence") && relay.includes("SendMessage,ListAgents"));
  assert.match(relay[relay.length - 1], /session named "repo-cd"/);
  assert.equal((db.prepare("SELECT status, delivery_state FROM mailbox_messages WHERE message_id = ?").get(idle.message_id) as any).status, "delivered");
  assert.equal((db.prepare("SELECT harness FROM spend_events WHERE harness = 'align-relay'").get() as any).harness, "align-relay");

  const gone = pending(db, "c-gone", "claude-code", "idle");
  w = mockWake({ agents: [] });
  const g = await pushMessage(db, gone, w.deps);
  assert.deepEqual([g.delivery_state, g.delivery_channel], ["woke_via_resume", "claude:resume"]);
  assert.deepEqual(w.starts[0].args.slice(0, 3), ["-p", "--resume", "c-gone"]);
  assert.equal(w.starts[0].cwd, "/synthetic/repo");

  const unconfirmed = pending(db, "c-idle2", "claude-code", "idle");
  w = mockWake({ agents: [{ sessionId: "c-idle2", status: "idle", kind: "background", name: "bg-1" }], relay: "FAILED: no such session" });
  assert.equal((await pushMessage(db, unconfirmed, w.deps)).delivery_state, "queued_target_idle");
  assert.equal((db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(unconfirmed.message_id) as any).status, "pending");
});

test("Codex queue --resume, codex exec resume fallback, OpenCode prompt_async, and honest queued states", async () => {
  const { db } = tmpDb();
  let w = mockWake();
  const cx = pending(db, "x-idle", "codex", "idle");
  const r = await pushMessage(db, cx, w.deps);
  assert.deepEqual([r.delivery_state, r.delivery_channel], ["woke_via_resume", "codex:queue"]);
  assert.deepEqual(w.runs[0].args.slice(0, 5), ["queue", "--thread", "x-idle", "--message", w.runs[0].args[4]]);
  assert.ok(w.runs[0].args.includes("--resume"));
  w = mockWake({ queueCode: 2 });
  const cx2 = pending(db, "x-idle2", "codex", "idle");
  const r2 = await pushMessage(db, cx2, w.deps);
  assert.deepEqual([r2.delivery_state, r2.delivery_channel], ["woke_via_resume", "codex:exec_resume"]);
  assert.deepEqual(w.starts[0].args.slice(0, 3), ["exec", "resume", "x-idle2"]);
  w = mockWake();
  assert.equal((await pushMessage(db, pending(db, "x-busy", "codex", "active"), w.deps)).delivery_state, "queued_for_busy_turn");
  const oc = pending(db, "o-idle", "opencode", "idle", { wake_url: "http://127.0.0.1:4096" });
  const r3 = await pushMessage(db, oc, w.deps);
  assert.deepEqual([r3.delivery_state, r3.delivery_channel], ["pushed_live", "opencode:prompt_async"]);
  assert.equal(w.posts[0].url, "http://127.0.0.1:4096/session/o-idle/prompt_async");
  assert.deepEqual(w.posts[0].body.parts[0].type, "text");
  const ag = await pushMessage(db, pending(db, "a-idle", "antigravity", "idle"), w.deps);
  assert.equal(ag.delivery_state, "queued_target_idle");
});

test("Stop flips a session to idle, a new prompt to active; align_steer returns delivery receipts", async () => {
  const w = mockWake({ agents: [{ sessionId: "life", status: "idle", kind: "interactive", name: "repo-zz" }] });
  const d = await daemon({ wake: w.deps });
  try {
    await hook(d.port, "claude", "SessionStart", { session_id: "life", cwd: "/synthetic/repo" });
    await hook(d.port, "claude", "Stop", { session_id: "life", stop_hook_active: false });
    assert.equal((d.ctx.db.prepare("SELECT status FROM sessions WHERE session_id = 'life'").get() as any).status, "idle");
    // The person's own steer (align supervise steer at a terminal that passed the person check, D50) is pushed live.
    const ctx = { db: d.ctx.db, home: d.home, mcp_session_id: null, now: Date.now(), wake: w.deps, actor: "human_cli" as const };
    const r = JSON.parse((await callTool(ctx, "align_steer", { target: { session_id: "life" }, mode: "next_turn", message: "Run the full test suite." })).content[0].text);
    assert.deepEqual([r.messages[0].delivery_state, r.messages[0].delivery_channel], ["pushed_live", "claude:send_message"]);
    await hook(d.port, "claude", "UserPromptSubmit", { session_id: "life", prompt: "continue" });
    assert.equal((d.ctx.db.prepare("SELECT status FROM sessions WHERE session_id = 'life'").get() as any).status, "active");
  } finally {
    await d.close();
  }
});

test("align project CLI creates, assigns, lists and merges through align-d, recorded as a human choice", async () => {
  const { projectCommand } = await import("../../src/supervision/brief-cli.ts");
  const d = await daemon();
  const env = { ...process.env, ALIGN_PORT: String(d.port) };
  const out: string[] = [];
  const w = (c: string) => void out.push(c);
  try {
    put(d.ctx.db, { at: Date.now(), session_id: "cli", repo_root: "/synthetic/cli", git_branch: "main" });
    assert.equal(await projectCommand(["create", "cli-proj", "--label", "CLI", "--description", "Synthetic CLI project"], env, w), 0);
    assert.equal(await projectCommand(["assign", "cli@main", "cli-proj"], env, w), 0);
    assert.equal((d.ctx.db.prepare("SELECT source FROM workstream_projects WHERE workstream_id = 'cli@main'").get() as any).source, "human");
    out.length = 0;
    assert.equal(await projectCommand(["list"], env, w), 0);
    assert.match(out.join(""), /cli-proj  CLI  \(1 workstream\)/);
    assert.equal(await projectCommand(["create", "other", "--label", "Other", "--description", "x"], env, w), 0);
    assert.equal(await projectCommand(["merge", "cli-proj", "other"], env, w), 0);
    assert.equal((d.ctx.db.prepare("SELECT project_id FROM workstream_projects WHERE workstream_id = 'cli@main'").get() as any).project_id, "other");
    assert.equal(await projectCommand(["assign", "only-one-arg"], env, w), 2);
  } finally {
    await d.close();
  }
});

// ---- v0.2.1 ---------------------------------------------------------------------------------------------------------

test("default grouping is $0: repo-name projects, worktrees collapse, no API call even with a key", async () => {
  const { db, home } = tmpDb();
  const now = Date.now();
  const { main, wt } = gitRepoWithWorktree();
  ingestEvent(db, { session_id: "m", harness: "synthetic-test", cwd: main, kind: "file_read", target: "f", status: "ok", ts: now }, now);
  ingestEvent(db, { session_id: "w", harness: "synthetic-test", cwd: wt, kind: "file_read", target: "f", status: "ok", ts: now }, now);
  const loose = path.join(tmpHome(), "notes");
  fs.mkdirSync(loose);
  ingestEvent(db, { session_id: "n", harness: "synthetic-test", cwd: loose, kind: "file_read", target: "x", status: "ok", ts: now }, now);
  const api = mockApi({ decision: { type: "choice", choice: "__NEW__", confidence: 0.9 }, mint: { project_id: "x", label: "X", description: "x" } });
  assert.equal(autoClassify(db), false);
  const r = await classifyPass(db, classifierConfig(apiEnv(home), api.post), now);
  assert.equal(api.calls.length, 0);
  assert.equal(r.api, null);
  const rows = Object.fromEntries((db.prepare("SELECT workstream_id, project_id, source FROM workstream_projects").all() as any[]).map((x) => [x.workstream_id, `${x.project_id}/${x.source}`]));
  // Whichever is seen first names the project; the other joins it through the learned repository root.
  assert.match(rows["proj@main"], /^proj\/(repo_name|cache)$/);
  assert.match(rows["feat@feat"], /^proj\/(repo_name|git_common_dir)$/);
  assert.equal(listProjects(db).filter((p) => p.project_id.startsWith("proj")).length, 1);
  assert.equal(rows["notes@nogit"], "notes/repo_name");
  assert.equal(getProject(db, "proj")!.description.startsWith("Repository at "), true);
  // A different folder with the same name gets its own numbered project.
  const other = path.join(tmpHome(), "notes");
  fs.mkdirSync(other);
  ingestEvent(db, { session_id: "n2", harness: "synthetic-test", cwd: other, kind: "file_read", target: "x", status: "ok", ts: now }, now);
  db.prepare("UPDATE sessions SET workstream_id = 'notes2@nogit' WHERE session_id = 'n2'").run();
  assert.equal(groupByRepoName(db, "notes2@nogit", now), "notes-2");
});

test("auto on: a new workstream goes to the API once; failures fall back to repo name; human bindings stay", async () => {
  const { db, home } = tmpDb();
  const now = Date.now();
  put(db, { at: now, session_id: "a", repo_root: "/synthetic/alpha", git_branch: "main" });
  put(db, { at: now, session_id: "h", repo_root: "/synthetic/kept", git_branch: "main" });
  createProject(db, { project_id: "mine", label: "Mine", description: "chosen by a person", workstream_ids: ["kept@main"] }, "human", now);
  setAutoClassify(db, true);
  const ok = mockApi({ decision: { type: "choice", choice: "__NEW__", confidence: 0.9 }, mint: { project_id: "alpha-site", label: "Alpha site", description: "synthetic" } });
  const r = await classifyPass(db, classifierConfig(apiEnv(home), ok.post), now);
  assert.deepEqual([r.api?.outcome, r.api?.project_id], ["minted", "alpha-site"]);
  assert.equal(ok.calls.filter((c) => c.url.endsWith("/decisions")).length, 1);
  // Bound workstreams are never asked again, and the person's binding is untouched.
  await classifyPass(db, classifierConfig(apiEnv(home), ok.post), now + MIN);
  assert.equal(ok.calls.length, 2);
  assert.deepEqual({ ...(db.prepare("SELECT project_id, source FROM workstream_projects WHERE workstream_id = 'kept@main'").get() as any) }, { project_id: "mine", source: "human" });
  put(db, { at: now, session_id: "b", repo_root: "/synthetic/beta", git_branch: "main" });
  const down = mockApi({ status: 503 });
  const r2 = await classifyPass(db, classifierConfig(apiEnv(home), down.post), now + 2 * MIN);
  assert.equal(r2.api?.outcome, "cooldown");
  assert.deepEqual({ ...(db.prepare("SELECT project_id, source FROM workstream_projects WHERE workstream_id = 'beta@main'").get() as any) }, { project_id: "beta", source: "repo_name" });
  await classifyPass(db, classifierConfig(apiEnv(home), down.post), now + 3 * MIN);
  assert.equal(down.calls.length, 1); // once per workstream
});

test("align_project rename and auto, and the project CLI equivalents", async () => {
  const d = await daemon();
  const env = { ...process.env, ALIGN_PORT: String(d.port) };
  const out: string[] = [];
  const w = (c: string) => void out.push(c);
  try {
    const { projectCommand } = await import("../../src/supervision/brief-cli.ts");
    createProject(d.ctx.db, { project_id: "p", label: "Old", description: "old text" }, "human");
    assert.equal(await projectCommand(["rename", "p", "--label", "New name"], env, w), 0);
    assert.deepEqual([getProject(d.ctx.db, "p")!.label, getProject(d.ctx.db, "p")!.description], ["New name", "old text"]);
    assert.equal(await projectCommand(["rename", "p"], env, w), 2);
    assert.equal(await projectCommand(["auto", "on"], env, w), 0);
    assert.equal(autoClassify(d.ctx.db), true);
    out.length = 0;
    await projectCommand(["list"], env, w);
    assert.match(out.join(""), /Auto classification: on/);
    const ctx = { db: d.ctx.db, home: null, mcp_session_id: null, now: Date.now() };
    const r = JSON.parse((await callTool(ctx, "align_project", { action: "auto", enabled: false })).content[0].text);
    assert.equal(r.auto, false);
    assert.equal(autoClassify(d.ctx.db), false);
    assert.equal(renameProject(d.ctx.db, "p", { description: "new text" }).description, "new text");
  } finally {
    await d.close();
  }
});

test("background Claude sessions: state 'blocked' is not mid-turn, a background idle state relays, unknown states never claim busy", async () => {
  const { db } = tmpDb();
  let w = mockWake({ agents: [{ sessionId: "bg-blocked", kind: "background", state: "blocked", name: "bg-a" }] });
  const r = await pushMessage(db, pending(db, "bg-blocked", "claude-code", "active"), w.deps);
  assert.equal(r.delivery_state, "queued_target_idle");
  assert.match(r.note!, /background session is blocked/);
  assert.doesNotMatch(r.note!, /mid-turn/);
  assert.equal(w.runs.filter((x) => x.args[0] === "-p").length, 0);
  w = mockWake({ agents: [{ sessionId: "bg-idle", kind: "background", state: "idle", name: "bg-b" }] });
  assert.equal((await pushMessage(db, pending(db, "bg-idle", "claude-code", "idle"), w.deps)).delivery_state, "pushed_live");
  w = mockWake({ agents: [{ sessionId: "bg-run", kind: "background", state: "running", name: "bg-c" }] });
  const run = await pushMessage(db, pending(db, "bg-run", "claude-code", "active"), w.deps);
  // A next_turn message never reaches a running turn: the receipt says so (0.3.1; it used to claim the next tool call).
  assert.deepEqual([run.delivery_state, run.note], ["queued_for_busy_turn", "background session is mid-turn; next_turn waits for the next user prompt (send mid_turn_advisory or mid_turn_interrupt to reach the running turn)"]);
  w = mockWake({ agents: [{ sessionId: "bg-odd", kind: "background", state: "hibernating", name: "bg-d" }] });
  const odd = await pushMessage(db, pending(db, "bg-odd", "claude-code", "active"), w.deps);
  assert.equal(odd.delivery_state, "queued_target_idle");
  assert.match(odd.note!, /unrecognized state \(hibernating\)/);
  assert.equal(agentActivity({ kind: "interactive", status: "busy" }), "busy");
});

test("wake PATH: missing CLI directories are appended, binaries resolve, and /health reports them", async () => {
  const home = tmpHome();
  const p = withWakePath("/usr/bin:/bin", home).split(":");
  assert.deepEqual(p.slice(0, 2), ["/usr/bin", "/bin"]);
  for (const dir of [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) assert.ok(p.includes(dir));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(findOnPath("claude", withWakePath("/nonexistent", home)), path.join(bin, "claude"));
  const deps = realWakeDeps({ HOME: home, PATH: "/usr/bin:/bin" });
  assert.ok(deps.env.PATH!.includes(bin));
  const d = await daemon({ wake: deps });
  try {
    const h = await request(d.port, "GET", "/health");
    assert.equal(h.json.wake.claude, path.join(bin, "claude"));
  } finally {
    await d.close();
  }
});

test("v8 migration widens workstream_projects.source on an existing v7 database and keeps its rows", async () => {
  const { openDb } = await import("../../src/supervision/db/open.ts");
  const { db, home } = tmpDb();
  createProject(db, { project_id: "kept", label: "Kept", description: "x" }, "human");
  db.exec(`DROP TABLE workstream_projects;
    CREATE TABLE workstream_projects (workstream_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
      source TEXT NOT NULL CHECK (source IN ('cache','git_common_dir','decision_api','supervisor','human')), confidence REAL, decided_at INTEGER NOT NULL);
    INSERT INTO workstream_projects VALUES ('old@main', 'kept', 'human', NULL, 1);
    UPDATE meta SET value = '7' WHERE key = 'schema_version';`);
  db.close();
  const db2 = openDb(path.join(home, "align.db"));
  assert.equal((db2.prepare("SELECT project_id FROM workstream_projects WHERE workstream_id = 'old@main'").get() as any).project_id, "kept");
  db2.prepare("INSERT INTO workstream_projects VALUES ('new@main', 'kept', 'repo_name', NULL, 2)").run();
  assert.equal((db2.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as any).value, String(SCHEMA_VERSION));
});
