// Align v0.3.0 tests. Every session, prompt, transcript line, file and process output here is SYNTHETIC; no harness
// process or network call is made (wake transports are mocked).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { put, tmpDb, tmpHome, daemon, hook, request, T0, MIN } from "./helpers.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { brief, COMPACT_RECOMMENDED_TOKENS } from "../../src/supervision/engine/brief.ts";
import { cleanPrompt, recordAssistantSummary } from "../../src/supervision/engine/ingest.ts";
import { drain, steer } from "../../src/supervision/engine/mailbox.ts";
import { pushMessage, type WakeDeps } from "../../src/supervision/engine/wake.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { resolveWindow } from "../../src/supervision/time.ts";
import { isVerifyCommand, shellWriteTargets } from "../../src/supervision/engine/commands.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyDeterministic, createProject, groupByRepoName, isBroadPrefix, matchPrefix } from "../../src/supervision/engine/projects.ts";
import { workstreamId } from "../../src/supervision/workstream.ts";
import { priceRequest } from "../../src/supervision/spend/prices.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { decodeArgs, parseAntigravityLine, initAntigravityState } from "../../src/supervision/spend/antigravity.ts";
import { pruneStale } from "../../src/supervision/engine/compactor.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { LISTED, SUPERVISOR_TOOL_NAMES } from "../../src/supervision/mcp/listed.ts";

const counts = (o: Partial<Record<"input" | "output" | "cache_read", number>>) => ({ input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0, ...o });

// ---- A. One delivery per message, final receipts ----------------------------------------------------------------------

function claudeSession(db: any, id: string, status = "idle") {
  put(db, { at: Date.now(), session_id: id, harness: "claude-code", cwd: "/synthetic/repo" });
  db.prepare("UPDATE sessions SET status = ? WHERE session_id = ?").run(status, id);
}

const promptHook = (db: any, session_id: string, prompt: string) =>
  handleHook(db, null, parseHookInput("claude", "UserPromptSubmit", { session_id, prompt, cwd: "/synthetic/repo" }, new Map())!);

const deliveredEvents = (db: any, id: string) => (db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE kind = 'steer_delivered' AND target = ?").get(id) as any).n;

function relayDeps(onRelay?: () => void | Promise<void>, agents = [{ sessionId: "w1", kind: "interactive", status: "idle", name: "repo-w1" }]) {
  const runs: string[][] = [];
  const d: WakeDeps = {
    env: {},
    run: async (cmd, args) => {
      runs.push([cmd, ...args]);
      if (args[0] === "agents") return { code: 0, stdout: JSON.stringify(agents), stderr: "" };
      await onRelay?.();
      return { code: 0, stdout: JSON.stringify({ result: "SENT", usage: { input_tokens: 10, output_tokens: 1 } }), stderr: "" };
    },
    start: async () => ({ ok: true, note: "running" }),
    post: async () => ({ status: 200 }),
  };
  return { d, runs };
}

test("a SendMessage-relayed message arriving in the prompt is confirmed once and not injected again", async () => {
  const { db } = tmpDb();
  claudeSession(db, "w1");
  const m = steer(db, { target: { session_id: "w1" }, mode: "next_turn", message: "Please rebase onto main.", force: true }).messages[0];
  const other = steer(db, { target: { session_id: "w1" }, mode: "next_turn", message: "Also update the changelog.", force: true }).messages[0];
  // The relay process delivers it; the session's prompt hook fires before the relay process exits.
  const { d } = relayDeps(() => {
    const prompt = `<cross-session-message from="relay">[Align supervisor message, normal priority, id ${m.message_id}]\nPlease rebase onto main.</cross-session-message>`;
    const out = promptHook(db, "w1", prompt);
    const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string;
    assert.ok(!ctx.includes(m.message_id), "the relayed message is not injected a second time");
    assert.ok(ctx.includes(other.message_id), "other pending messages are still delivered");
  });
  const r = await pushMessage(db, m, d);
  const row = db.prepare("SELECT status, delivery_state, delivery_note FROM mailbox_messages WHERE message_id = ?").get(m.message_id) as any;
  assert.equal(row.status, "delivered");
  assert.equal(row.delivery_state, "pushed_live");
  assert.match(row.delivery_note, /confirmed on prompt intake/);
  assert.equal(r.delivery_state, "pushed_live");
  assert.equal(deliveredEvents(db, m.message_id), 1, "exactly one steer_delivered row");
  assert.equal((db.prepare("SELECT latest_user_prompt FROM sessions WHERE session_id = 'w1'").get() as any).latest_user_prompt, null);
});

test("hook drains always finalize delivery_state to delivered_hook and clear a stale note", () => {
  const { db } = tmpDb();
  claudeSession(db, "h1", "active");
  const m = steer(db, { target: { session_id: "h1" }, mode: "stop_gate", message: "Run the tests before stopping.", force: true }).messages[0];
  db.prepare("UPDATE mailbox_messages SET delivery_state = 'waking', delivery_note = 'push still running' WHERE message_id = ?").run(m.message_id);
  const got = drain(db, "h1", ["stop_gate"], "claude-code:Stop", T0);
  assert.equal(got.length, 1);
  const row = db.prepare("SELECT delivery_state, delivery_note FROM mailbox_messages WHERE message_id = ?").get(m.message_id) as any;
  assert.deepEqual({ ...row }, { delivery_state: "delivered_hook", delivery_note: null });
});

test("the relay is not spawned when the message was delivered while claude agents ran", async () => {
  const { db } = tmpDb();
  claudeSession(db, "w2");
  const m = steer(db, { target: { session_id: "w2" }, mode: "next_turn", message: "Stop and summarize.", force: true }).messages[0];
  const runs: string[][] = [];
  const d: WakeDeps = {
    env: {},
    run: async (cmd, args) => {
      runs.push([cmd, ...args]);
      if (args[0] === "agents") {
        drain(db, "w2", ["next_turn"], "claude-code:UserPromptSubmit"); // the human typed meanwhile
        return { code: 0, stdout: JSON.stringify([{ sessionId: "w2", kind: "interactive", status: "idle", name: "w2" }]), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ result: "SENT" }), stderr: "" };
    },
    start: async () => ({ ok: true, note: "" }),
    post: async () => ({ status: 200 }),
  };
  const r = await pushMessage(db, m, d);
  assert.equal(runs.filter((x) => x[1] === "-p").length, 0);
  assert.equal(r.delivery_state, "delivered_hook");
});

test("a relay that finishes after a hook delivery adds no event and stamps nothing backdated", async () => {
  const { db } = tmpDb();
  claudeSession(db, "w3");
  const m = steer(db, { target: { session_id: "w3" }, mode: "next_turn", message: "Check the deploy.", force: true }).messages[0];
  const { d, runs } = relayDeps(() => void drain(db, "w3", ["next_turn"], "claude-code:UserPromptSubmit", 5_000), [{ sessionId: "w3", kind: "interactive", status: "idle", name: "w3" }]);
  const r = await pushMessage(db, m, d, 1_000);
  assert.equal(runs.filter((x) => x[1] === "-p").length, 1);
  assert.equal(r.delivery_state, "delivered_hook");
  assert.equal(deliveredEvents(db, m.message_id), 0); // the drain path itself records via its caller; the relay adds none
  // A real delivery is stamped when it completes, not when the steer started.
  const m2 = steer(db, { target: { session_id: "w3" }, mode: "next_turn", message: "Second.", force: true }).messages[0];
  const late = relayDeps(undefined, [{ sessionId: "w3", kind: "interactive", status: "idle", name: "w3" }]);
  late.d.now = () => 99_000;
  await pushMessage(db, m2, late.d, 1_000);
  assert.equal((db.prepare("SELECT delivered_at FROM mailbox_messages WHERE message_id = ?").get(m2.message_id) as any).delivered_at, 99_000);
  assert.equal((db.prepare("SELECT ts FROM exec_events WHERE kind = 'steer_delivered' AND target = ?").get(m2.message_id) as any).ts, 99_000);
  const relay = late.runs.find((x) => x[1] === "-p")!;
  assert.match(relay[relay.length - 1], /Do not ask the target session to reply to you\./);
});

// ---- B. Frictionless schemas, per-tab watermarks --------------------------------------------------------------------

test("windows: align_brief({}) defaults to 2h; 30m, 1h, 6h work; 0m and 999d fail cleanly", async () => {
  const { db } = tmpDb();
  put(db, { at: T0 });
  const ctx = { db, home: null, mcp_session_id: null, now: T0 + MIN };
  const b = JSON.parse((await callTool(ctx, "align_brief", {})).content[0].text);
  assert.equal(b.window.label, "2h");
  for (const w of ["30m", "1h", "6h", "15m", "7d"]) {
    const r = await callTool(ctx, "align_brief", { window: w });
    assert.ok(!r.isError, w);
    assert.equal(JSON.parse(r.content[0].text).window.label, w);
  }
  for (const w of ["0m", "999d", "2w", "abc"]) {
    const r = await callTool(ctx, "align_brief", { window: w });
    assert.equal(r.isError, true, w);
  }
  assert.equal(resolveWindow("30m", 1_000_000_000).from, 1_000_000_000 - 30 * MIN);
  assert.throws(() => resolveWindow("0h"), /invalid window/);
  const spend = await callTool(ctx, "align_spend", {});
  assert.ok(!spend.isError);
  assert.equal(JSON.parse(spend.content[0].text).group_by, "project");
  assert.ok(!(await callTool(ctx, "align_collisions", {})).isError);
});

test("align_steer accepts a bare session id (and a bare workstream id)", async () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "bare-1", harness: "claude-code" });
  const ctx = { db, home: null, mcp_session_id: null, now: T0 + MIN };
  const r = JSON.parse((await callTool(ctx, "align_steer", { target: "bare-1", mode: "next_turn", message: "Ship it." })).content[0].text);
  assert.equal(r.messages[0].to_session_id, "bare-1");
  const ws = JSON.parse((await callTool(ctx, "align_steer", { target: "repo@main", mode: "next_turn", message: "All of you.", force: true })).content[0].text);
  assert.equal(ws.messages[0].to_workstream_id, "repo@main");
  const bad = await callTool(ctx, "align_steer", { target: "no-such-session", mode: "next_turn", message: "x" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /no session/);
});

test("two MCP connections from the same client keep separate since_last_brief watermarks", async () => {
  const d = await daemon();
  try {
    const open = async () => (await request(d.port, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "antigravity-client", version: "1" } } })).headers["mcp-session-id"] as string;
    const [a, b] = [await open(), await open()];
    const call = (sid: string) => request(d.port, "POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "align_brief", arguments: { window: "2h", include: ["summary", "since_last_brief"] } } }, { "mcp-session-id": sid });
    await call(a);
    await call(b);
    const keys = (d.ctx.db.prepare("SELECT viewer_key FROM brief_watermarks ORDER BY viewer_key").all() as any[]).map((r) => r.viewer_key);
    assert.deepEqual(keys, [`antigravity-client:${a.slice(0, 12)}`, `antigravity-client:${b.slice(0, 12)}`].sort());
    // Old per-tab keys are pruned after 7 days; the CLI and default keys stay.
    d.ctx.db.prepare("INSERT INTO brief_watermarks VALUES ('align-cli', 1), ('default', 1), ('old-tab:abc', 1)").run();
    pruneStale(d.ctx.db, Date.now());
    const left = (d.ctx.db.prepare("SELECT viewer_key FROM brief_watermarks").all() as any[]).map((r) => r.viewer_key);
    assert.ok(left.includes("align-cli") && left.includes("default") && !left.includes("old-tab:abc"));
  } finally {
    await d.close();
  }
});

// ---- C. Shell parsing and verification -------------------------------------------------------------------------------

test("shellWriteTargets: quoted scripts yield no edits; cd moves relative redirect targets", () => {
  assert.deepEqual(shellWriteTargets("python3 -c 'if v > 1e12:\n  print(v)'"), []);
  assert.deepEqual(shellWriteTargets(`python3 -c "x = 1; print(\\"a > b\\") if v > 1e12 else 0"`), []);
  assert.deepEqual(shellWriteTargets("cd /a/b; cat > prompt.txt <<'EOF'\nhi\nEOF"), ["/a/b/prompt.txt"]);
  assert.deepEqual(shellWriteTargets("cd v3 && echo hi > out.txt", "/synthetic/w"), ["/synthetic/w/v3/out.txt"]);
  assert.deepEqual(shellWriteTargets("cd $DIR; echo hi > out.txt; echo x > /synthetic/abs.txt"), ["/synthetic/abs.txt"]);
  assert.deepEqual(shellWriteTargets("echo hi > out.txt"), ["out.txt"]);
  // Antigravity's double-encoded, truncated command: decoded, its heredoc body is not read as shell.
  const enc = JSON.stringify("python3 - <<'EOF'\nimport json\nif ts > 1e12: ts = ts / 1000\nprint(ts)\n").slice(0, -1) + "\n<truncated 2723 bytes>";
  const args = decodeArgs({ CommandLine: enc }) as any;
  assert.match(args.CommandLine, /^python3 - <<'EOF'\nimport json\n/);
  assert.deepEqual(normalizeTool("run_command", args, "/synthetic/w").items.map((i) => i.kind), ["shell"]);
  assert.deepEqual(normalizeTool("run_command", { CommandLine: enc }, "/synthetic/w").items.map((i) => i.kind), ["shell"]);
});

test("custom eval harnesses and checksum checks count as verification", () => {
  for (const c of ["python3 tests/calibration.py", "bash gauntlet.sh", "shasum -a 256 -c answers.sha256", "./scripts/run_gauntlet.sh --all", "python eval_suite.py", "sha256sum --check SUMS"]) assert.equal(isVerifyCommand(c), true, c);
  for (const c of ["python3 train.py", "shasum -a 256 file.bin", "bash deploy.sh"]) assert.equal(isVerifyCommand(c), false, c);
});

// ---- D. Projects and prices -----------------------------------------------------------------------------------------

test("broad prefixes are refused when stored and ignored when matching; nogit siblings never fall into root", () => {
  const home = os.homedir();
  for (const p of ["/", "", home, home + "/", "/Users", "/tmp", "/Volumes", "/x"]) assert.equal(isBroadPrefix(p), true, p);
  assert.equal(isBroadPrefix("/synthetic/a"), false);
  assert.equal(matchPrefix(["/"], ["/anything/at/all"]), null);
  assert.equal(matchPrefix([home], [home]), null);
  const { db } = tmpDb();
  const p = createProject(db, { project_id: "root-nogit", label: "root", description: "x", path_prefixes: ["/", home, "/synthetic/keep/"] }, "repo_name", T0);
  assert.deepEqual(JSON.parse(p.path_prefixes_json), ["/synthetic/keep/"]);
  put(db, { at: T0, session_id: "bf", repo_root: null, git_branch: null, cwd: "/synthetic/elsewhere/bytefight" });
  db.prepare("UPDATE projects SET path_prefixes_json = '[\"/\"]' WHERE project_id = 'root-nogit'").run(); // a legacy row
  assert.equal(classifyDeterministic(db, "bytefight@nogit", T0), null);
  put(db, { at: T0, session_id: "rt", repo_root: null, git_branch: null, cwd: "/" });
  const id = groupByRepoName(db, (db.prepare("SELECT workstream_id FROM sessions WHERE session_id = 'rt'").get() as any).workstream_id, T0);
  assert.deepEqual(JSON.parse((db.prepare("SELECT path_prefixes_json FROM projects WHERE project_id = ?").get(id) as any).path_prefixes_json), []);
});

test("generic leaf folders outside git take a parent's name", () => {
  const h = os.homedir();
  assert.equal(workstreamId(null, null, `${h}/professional/wriva-week1/neon-plan/report`), "neon-plan@nogit");
  assert.equal(workstreamId(null, null, `${h}/professional/bytefight/agent-dev`), "bytefight@nogit");
  assert.equal(workstreamId(null, null, `${h}/professional/report`), "report@nogit"); // never an umbrella folder
  assert.equal(workstreamId(null, null, "/synthetic/plain"), "plain@nogit");
});

test("align_project assign takes a session_id", async () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "as1", repo_root: "/synthetic/assign", git_branch: "dev" });
  createProject(db, { project_id: "target", label: "T", description: "x" }, "human", T0);
  const r = JSON.parse((await callTool({ db, home: null, mcp_session_id: null, now: T0 }, "align_project", { action: "assign", session_id: "as1", project_id: "target" })).content[0].text);
  assert.equal(r.assigned.workstream_id, "assign@dev");
});

test("thinking-level Gemini names price from the base card; other unknown models stay unpriced", () => {
  const { db } = tmpDb();
  const base = priceRequest("gemini-2.5-pro", counts({ input: 1000, output: 1000 }));
  const lvl = priceRequest("gemini-2.5-pro-xhigh", counts({ input: 1000, output: 1000 }));
  assert.ok(base.est_list_usd_micros! > 0);
  assert.equal(lvl.est_list_usd_micros, base.est_list_usd_micros);
  assert.equal(priceRequest("gemini-4-hydrogen-tiered-high", counts({ input: 1000 })).unpriced, "unknown_model");
  assert.equal(priceRequest("gemini-2.5-pro-turbo", counts({ input: 1000 })).unpriced, "unknown_model");
  assert.equal(priceRequest("gemini-3-pro-preview-xhigh", counts({ input: 1000 })).unpriced, "unknown_model"); // only <family>-<name>-<level>
  // Per-project spend leaves checkpoints out of "unpriced".
  put(db, { at: T0, session_id: "ag", harness: "antigravity", repo_root: "/synthetic/ag", git_branch: "main" });
  recordSpend(db, { request_key: "ck1", ts: T0, session_id: "ag", harness: "antigravity", provider: "google", model: "antigravity-checkpoint", input_tokens: 10, output_tokens: 3000 });
  recordSpend(db, { request_key: "g1", ts: T0, session_id: "ag", harness: "antigravity", provider: "google", model: "gemini-2.5-pro-high", input_tokens: 10, output_tokens: 10 });
  const g = (brief(db, { window: "2h", group_by: "workstream" }, T0 + MIN) as any).workstreams[0];
  assert.equal(g.spend.by_harness.antigravity.unpriced, 0);
  assert.equal(g.spend.checkpoint_requests, 1);
  assert.equal(g.spend.by_model["antigravity-checkpoint"], undefined);
});

// ---- E. v9 migration and hygiene --------------------------------------------------------------------------------------

test("v9 migration: slim indexes, stale open calls, broad prefixes, test-source tails and 1e12 phantoms cleaned", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  let db = openDb(file);
  const now = Date.now();
  put(db, { at: now - 3 * 86_400_000, session_id: "old", harness: "codex", cwd: "/synthetic/elsewhere/bytefight", repo_root: null, git_branch: null });
  put(db, { at: now, session_id: "edit", kind: "file_edit", target: "/synthetic/repo/1e12:", status: "unconfirmed" });
  put(db, { at: now, session_id: "edit", kind: "shell", target: "bash gauntlet.sh" });
  db.prepare("UPDATE exec_events SET is_verify = 0, is_test = 0 WHERE target = 'bash gauntlet.sh'").run();
  db.prepare("INSERT INTO open_calls VALUES ('old', 'c1', 1, ?)").run(now - 40 * 86_400_000);
  db.prepare("INSERT INTO projects VALUES ('root-nogit', 'root', 'x', '[\"/\"]', 1, 1)").run();
  db.prepare("INSERT INTO workstream_projects VALUES ('bytefight@nogit', 'root-nogit', 'cache', NULL, 1), ('root@nogit', 'root-nogit', 'repo_name', NULL, 1)").run();
  const span = (db.prepare("SELECT span_id FROM exec_spans LIMIT 1").get() as any).span_id;
  db.prepare("UPDATE exec_spans SET outcome_tail = 'test(\"x\", () => {', is_waste = 1, waste_reason = '5 edits to /synthetic/repo/1e12: within 15m with no passing test' WHERE span_id = ?").run(span);
  // Make it a v8 database with the three old indexes.
  db.exec(`CREATE INDEX ev_kind_ts ON exec_events(kind, ts, workstream_id, target); CREATE INDEX ev_repo_target ON exec_events(repo_root, target, ts);
    CREATE INDEX ev_session_target ON exec_events(session_id, target, ts); UPDATE meta SET value = '8' WHERE key = 'schema_version';`);
  db.close();
  db = openDb(file);
  const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'exec_events'").all() as any[]).map((r) => r.name);
  for (const gone of ["ev_kind_ts", "ev_repo_target", "ev_session_target"]) assert.ok(!idx.includes(gone), gone);
  for (const kept of ["ev_kind_ts_v9", "ev_file_edit_ts", "ev_repo_edit_target", "ev_session_edit_target"]) assert.ok(idx.includes(kept), kept);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM open_calls").get() as any).n, 0);
  assert.equal((db.prepare("SELECT path_prefixes_json AS p FROM projects WHERE project_id = 'root-nogit'").get() as any).p, "[]");
  assert.deepEqual((db.prepare("SELECT workstream_id FROM workstream_projects WHERE project_id = 'root-nogit'").all() as any[]).map((r) => r.workstream_id), ["root@nogit"]);
  const s = db.prepare("SELECT outcome_tail, is_waste, waste_reason FROM exec_spans WHERE span_id = ?").get(span) as any;
  assert.deepEqual({ ...s }, { outcome_tail: null, is_waste: 0, waste_reason: null });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE target GLOB '*:'").get() as any).n, 0);
  assert.equal((db.prepare("SELECT is_verify FROM exec_events WHERE target = 'bash gauntlet.sh'").get() as any).is_verify, 1);
  assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as any).value, String(SCHEMA_VERSION));
  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as any[]).map((r) => r.detail).join(" | ");
  assert.match(plan("SELECT COUNT(*) FROM exec_events WHERE session_id = 'a' AND target = 'b' AND ts >= 1 AND ts <= 2 AND kind = 'file_edit' AND status IN ('ok','unconfirmed')"), /ev_session_edit_target/);
  assert.match(plan("SELECT session_id FROM exec_events WHERE repo_root = 'r' AND target = 't' AND ts >= 1 AND ts <= 2 AND kind = 'file_edit'"), /ev_repo_edit_target/);
  db.close();
});

test("v10: a project made for '/' loses the roots it learned through the black hole; explicit bindings stay", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  let db = openDb(file);
  db.prepare(`INSERT INTO projects VALUES ('root-nogit', 'root', 'Repository at /', '["/synthetic/learned/ardupilot"]', 1, 1), ('kept', 'k', 'Repository at /synthetic/kept', '["/synthetic/kept"]', 1, 1)`).run();
  db.prepare("INSERT INTO workstream_projects VALUES ('ardupilot@master', 'root-nogit', 'cache', NULL, 1), ('root@nogit', 'root-nogit', 'repo_name', NULL, 1), ('k@main', 'kept', 'cache', NULL, 1)").run();
  db.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run();
  db.close();
  db = openDb(file);
  assert.equal((db.prepare("SELECT path_prefixes_json AS p FROM projects WHERE project_id = 'root-nogit'").get() as any).p, "[]");
  assert.deepEqual((db.prepare("SELECT workstream_id FROM workstream_projects ORDER BY 1").all() as any[]).map((r) => r.workstream_id), ["k@main", "root@nogit"]);
  assert.equal((db.prepare("SELECT path_prefixes_json AS p FROM projects WHERE project_id = 'kept'").get() as any).p, '["/synthetic/kept"]');
  db.close();
});

test("stale open calls stop feeding stalls: idle at the prompt, or the session moved on", () => {
  const { db } = tmpDb();
  const now = T0 + 5 * 3_600_000;
  put(db, { at: T0, session_id: "oc" });
  db.prepare("INSERT INTO open_calls VALUES ('oc', 'old', 1, ?), ('oc', 'fresh', 2, ?)").run(T0, now - MIN);
  db.prepare("UPDATE sessions SET last_active_at = ? WHERE session_id = 'oc'").run(now - MIN);
  pruneStale(db, now);
  assert.deepEqual((db.prepare("SELECT call_id FROM open_calls").all() as any[]).map((r) => r.call_id), ["fresh"]);
  handleHook(db, null, parseHookInput("claude", "Stop", { session_id: "oc" }, new Map())!, now);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM open_calls").get() as any).n, 0);
});

test("slash commands never become a session's goal or pivot", () => {
  assert.equal(cleanPrompt("/compact"), null);
  assert.equal(cleanPrompt("/goal clear"), null);
  assert.equal(cleanPrompt("ok approved"), "ok approved");
  assert.equal(cleanPrompt("/Users/synthetic/a.ts fails"), "/Users/synthetic/a.ts fails");
});

// ---- F. What workers last said, and how full their context is ---------------------------------------------------------

function transcriptFixtures(base: string, now: number) {
  const iso = (dt: number) => new Date(now - dt).toISOString();
  const claude = path.join(base, ".claude", "projects", "-synthetic", "cc-sess.jsonl");
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.writeFileSync(claude, [
    { type: "user", sessionId: "cc-sess", cwd: "/synthetic/cc", timestamp: iso(5 * MIN), message: { role: "user", content: "Run the synthetic eval." } },
    { type: "assistant", sessionId: "cc-sess", cwd: "/synthetic/cc", requestId: "req_1", timestamp: iso(4 * MIN), message: { id: "m1", model: "claude-sonnet-5-5", stop_reason: "tool_use", content: [{ type: "text", text: "Let me check." }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 600_000, cache_creation_input_tokens: 0 } } },
    { type: "assistant", sessionId: "cc-sess", cwd: "/synthetic/cc", requestId: "req_2", timestamp: iso(3 * MIN), message: { id: "m2", model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "All three synthetic stages are done: accuracy 0.91, recall 0.88. Paused for your approval." }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 650_000, cache_creation_input_tokens: 0 } } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const codex = path.join(base, ".codex", "sessions", "2026", "11", "25", "rollout-synthetic.jsonl");
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.writeFileSync(codex, [
    { timestamp: iso(5 * MIN), type: "session_meta", payload: { id: "cx-sess", session_id: "cx-sess", cwd: "/synthetic/cx", model: "gpt-6.2-sol" } },
    { timestamp: iso(4 * MIN), type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "synthetic instructions ".repeat(5) }] } },
    { timestamp: iso(3 * MIN), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "The synthetic smoke run passed; teardown verified." }] } },
    { timestamp: iso(2 * MIN), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 40_000, cached_input_tokens: 30_000, output_tokens: 100 }, last_token_usage: { input_tokens: 40_000, cached_input_tokens: 30_000, output_tokens: 100 } } } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const ag = path.join(base, ".gemini", "antigravity", "brain", "ag-sess", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(ag), { recursive: true });
  fs.writeFileSync(ag, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: iso(3 * MIN), model: "gemini-4-neon-medium", input_tokens: 2000, cache_read_tokens: 48_000, output_tokens: 300, content: "The synthetic plan is ready: three steps, the first is merged." },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
}

test("the tailer stores each harness's latest reply and context fill; scoped briefs and exec_log show them", async () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  transcriptFixtures(base, now);
  const t = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  await t.discoverAsync(now);
  await t.pollAsync(now, 5000);
  const row = (id: string) => db.prepare("SELECT last_assistant_summary AS s, recent_assistant_json AS r, context_tokens AS c FROM sessions WHERE session_id = ?").get(id) as any;
  const cc = row("cc-sess");
  assert.match(cc.s, /accuracy 0\.91/);
  assert.ok(!cc.s.includes("private") && !cc.s.includes("Let me check"));
  assert.equal(cc.c, 650_100);
  assert.equal(JSON.parse(cc.r).length, 1);
  assert.match(row("cx-sess").s, /smoke run passed/);
  assert.equal(row("cx-sess").c, 40_000);
  assert.match(row("ag-sess").s, /plan is ready/);
  assert.equal(row("ag-sess").c, 50_000);

  createProject(db, { project_id: "cc-proj", label: "CC", description: "x", workstream_ids: ["cc@nogit"] }, "human", now);
  put(db, { at: now - MIN, session_id: "cc-sess", repo_root: null, git_branch: null, cwd: "/synthetic/cc" });
  const b = brief(db, { window: "2h", filter: { project_id: "cc-proj" } }, now) as any;
  const detail = b.workstreams[0].sessions_detail[0];
  assert.equal(detail.session_id, "cc-sess");
  assert.equal(detail.context_tokens, 650_100);
  assert.equal(detail.compact_recommended, true);
  assert.match(detail.last_assistant_summary, /^<untrusted-text source="assistant_output">All three/);
  assert.ok(COMPACT_RECOMMENDED_TOKENS === 500_000);

  const log = JSON.parse((await callTool({ db, home: null, mcp_session_id: null, now }, "align_exec_log", { session_id: "cc-sess", include_messages: true })).content[0].text);
  assert.equal(log.recent_assistant_messages.length, 1);
  assert.match(log.recent_assistant_messages[0].text, /^<untrusted-text source="assistant_output">/);
});

test("a wide brief shows one line of output per project and stays within budget", () => {
  const { db } = tmpDb();
  const now = T0 + 30 * MIN;
  for (let p = 0; p < 6; p++) {
    put(db, { at: T0, session_id: `w${p}`, repo_root: `/synthetic/wide-${p}`, git_branch: "main", kind: "file_edit", target: `/synthetic/wide-${p}/a.ts` });
    createProject(db, { project_id: `wide-${p}`, label: `Wide ${p}`, description: "synthetic", workstream_ids: [`wide-${p}@main`] }, "human", T0);
    recordAssistantSummary(db, `w${p}`, `Project ${p} finished its synthetic run. ` + "Details follow. ".repeat(60), T0 + MIN);
    db.prepare("UPDATE sessions SET context_tokens = ?, context_tokens_at = ? WHERE session_id = ?").run(p === 0 ? 700_000 : 20_000, T0, `w${p}`);
  }
  const b = brief(db, { window: "2h" }, now) as any;
  assert.ok(JSON.stringify(b).length <= 12_000);
  assert.equal(b.workstreams.length, 6);
  assert.ok(b.workstreams.every((w: any) => w.sessions_detail === undefined));
  const w0 = b.workstreams.find((w: any) => w.id === "wide-0");
  assert.equal(w0.max_context_tokens, 700_000);
  assert.equal(w0.compact_recommended, true);
  const inner = /^<untrusted-text source="assistant_output">([\s\S]*)<\/untrusted-text>$/.exec(w0.latest_output)![1];
  assert.ok(inner.length <= 240 && inner.startsWith("Project 0 finished"));
  // The summary keeps the 3 newest distinct replies, newest first, older text never overwriting newer.
  recordAssistantSummary(db, "w1", "An older synthetic reply that arrives late from a backfill.", T0 - MIN);
  const s = db.prepare("SELECT last_assistant_summary, recent_assistant_json FROM sessions WHERE session_id = 'w1'").get() as any;
  assert.match(s.last_assistant_summary, /^Project 1/);
  assert.equal(JSON.parse(s.recent_assistant_json).length, 2);
  assert.ok(s.last_assistant_summary.length <= 600);
});

test("fitBudget counts its own trimmed_to_fit list toward the cap", async () => {
  const { fitBudget } = await import("../../src/supervision/engine/brief.ts");
  for (let pad = 11_700; pad <= 12_100; pad += 25) {
    const o: any = { steering_changes: [1, 2, 3], workstreams: Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, recent_spans: [1, 2, 3], top_edited_files: [1, 2, 3, 4, 5] })), filler: "x".repeat(pad - 400) };
    fitBudget(o, 12_000);
    assert.ok(JSON.stringify(o).length <= 12_000 || (o.trimmed_to_fit ?? []).includes("workstreams<=2"), `${pad}: ${JSON.stringify(o).length}`);
  }
});

// ---- Invariants ---------------------------------------------------------------------------------------------------------

test("default tools/list stays <= 4,400 bytes with 9 supervisor tools; normal hooks inject 0 bytes", async () => {
  assert.equal(SUPERVISOR_TOOL_NAMES.length, 9);
  const listed = JSON.stringify({ tools: SUPERVISOR_TOOL_NAMES.map((n) => ({ name: n, ...LISTED[n] })) });
  assert.ok(Buffer.byteLength(listed) <= 4400, `${Buffer.byteLength(listed)}`);
  const d = await daemon();
  try {
    for (const [ev, body] of [
      ["SessionStart", { session_id: "z1", cwd: "/synthetic/repo" }],
      ["UserPromptSubmit", { session_id: "z1", prompt: "work on it", cwd: "/synthetic/repo" }],
      ["PreToolUse", { session_id: "z1", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/synthetic/repo/a.ts" } }],
      ["PostToolUse", { session_id: "z1", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/synthetic/repo/a.ts" }, tool_response: {} }],
      ["Stop", { session_id: "z1" }],
    ] as const) {
      const out = await hook(d.port, "claude", ev, body);
      assert.equal(out.stdout, "", ev);
    }
  } finally {
    await d.close();
  }
});

test("antigravity transcript lines with a reply but no tool calls are final", () => {
  const st = initAntigravityState("/synthetic/.gemini/antigravity/brain/agx/.system_generated/logs/transcript.jsonl");
  const out = parseAntigravityLine(JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-medium", input_tokens: 1, output_tokens: 1, content: "A synthetic final answer long enough." }), st);
  const a = out.find((e) => e.kind === "assistant_text") as any;
  assert.equal(a.final, true);
  void DatabaseSync;
});
