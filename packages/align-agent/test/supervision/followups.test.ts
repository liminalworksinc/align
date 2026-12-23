// Follow-ups: intent / verification_state / narrative, shell-driven file edits, operator price overrides, the v1 -> v2
// migration, and the time-budgeted tailer. All sessions, prompts and files are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { put, tmpDb, tmpHome, daemon, hook, fakeRepo, T0, MIN } from "./helpers.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { cleanPrompt, recordPrompt, ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { shellWriteTargets, isVerifyCommand } from "../../src/supervision/engine/commands.ts";
import { normalizeTool, codeModeItems } from "../../src/supervision/engine/normalize.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { parsePriceFile, setPriceOverrides } from "../../src/supervision/spend/prices.ts";
import { recordSpend, priceSpend } from "../../src/supervision/spend/record.ts";
import { loadPriceOverrides } from "../../src/supervision/spend/overrides.ts";
import { plain, renderBrief } from "../../src/supervision/brief-cli.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";

const ws = (b: any, id = "repo@main") => b.workstreams.find((w: any) => w.id === id);

// ---- (2) intent, verification_state, narrative -------------------------------------------------------------------

test("cleanPrompt scrubs, bounds to 300 chars, and skips harness wrappers", () => {
  assert.equal(cleanPrompt("<task-notification>done</task-notification>"), null);
  assert.equal(cleanPrompt("  <system-reminder>x</system-reminder>"), null);
  assert.equal(cleanPrompt("<local-command-stdout>ok</local-command-stdout>"), null);
  assert.equal(cleanPrompt("fix the   cart\ntotal"), "fix the cart total");
  assert.ok(!cleanPrompt(`deploy with key sk-ant-${"z".repeat(40)}`)!.includes("zzzz"));
  assert.equal(cleanPrompt("x".repeat(500))!.length, 300);
});

test("verification_state follows exit statuses only: idle, unverified, check_passed, failing, stuck_loop", () => {
  const { db } = tmpDb();
  const at = (m: number) => T0 + m * MIN;
  const state = (now: number) => ws(brief(db, { window: "24h", group_by: "workstream" }, now)).verification_state;
  put(db, { at: at(0), kind: "shell", target: "npm test", status: "ok" });
  assert.equal(state(at(1)), "idle");
  put(db, { at: at(1), kind: "file_edit", target: "/synthetic/repo/a.ts" });
  assert.equal(state(at(2)), "unverified");
  // An unconfirmed run (no exit status) is never a pass.
  put(db, { at: at(2), kind: "shell", target: "npm run build", status: "unconfirmed" });
  assert.equal(state(at(3)), "unverified");
  put(db, { at: at(3), kind: "shell", target: "npm run build", status: "ok", exit_code: 0 });
  assert.equal(state(at(4)), "check_passed");
  put(db, { at: at(4), kind: "file_edit", target: "/synthetic/repo/a.ts" });
  assert.equal(state(at(5)), "unverified");
  put(db, { at: at(5), kind: "shell", target: "npx eslint .", status: "error", exit_code: 1 });
  assert.equal(state(at(6)), "failing");
  for (let i = 0; i < 4; i++) put(db, { at: at(6) + i, kind: "shell", target: "pytest -x", status: "error", exit_code: 1 });
  assert.equal(state(at(7)), "stuck_loop");
  assert.equal(state(at(30)), "failing"); // loop no longer live after 15 minutes; last check still failed
});

test("narrative and intent: deterministic one line plus the latest real user prompt", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "w1", kind: "file_edit", target: "/synthetic/repo/src/cart.ts" });
  put(db, { at: T0 + MIN, session_id: "w1", kind: "shell", target: "npm test", status: "ok", exit_code: 0 });
  recordPrompt(db, "w1", "Fix the cart rounding bug", T0 - MIN);
  assert.equal(recordPrompt(db, "w1", "<system-reminder>ignore</system-reminder>", T0), false);
  db.prepare("INSERT INTO escalations (escalation_id, session_id, harness, workstream_id, kind, question_text, status, created_at) VALUES ('e','w1','synthetic-test','repo@main','clarification','q?','open',?)").run(T0);
  const b = brief(db, { window: "24h", group_by: "workstream" }, T0 + 5 * MIN) as any;
  const w = ws(b);
  assert.equal(w.verification_state, "check_passed");
  assert.equal(plain(w.narrative), "Check passed: 1 live session, 1 file edited, 1 command in 1 work span, last 4m ago; npm test passed 4m ago, after the last edit; 1 question waiting for you.");
  // One prompt: it is both the goal and the latest pivot, so only the goal is shown.
  assert.equal(w.session_goal, '<untrusted-text source="user_prompt">Fix the cart rounding bug</untrusted-text>');
  assert.equal(w.latest_pivot, null);
  assert.equal(plain(w.projection), "waiting on your answer to 1 question");
  assert.equal((brief(db, { window: "24h", group_by: "workstream" }, T0 + 5 * MIN) as any).workstreams[0].narrative, w.narrative);
  const text = renderBrief(b);
  assert.match(text, /repo@main  \[check passed\]  waiting on your answer to 1 question\n    Check passed: 1 live session/);
  assert.match(text, /Task: "Fix the cart rounding bug"/, "a goal is what the team's plan names");
  // The log is read later and holds an earlier prompt than the hooks told: that one is the task, and the latest stays.
  assert.equal(recordPrompt(db, "w1", "Look at the cart", T0 - 5 * MIN), false);
  assert.match(renderBrief(brief(db, { window: "24h", group_by: "workstream" }, T0 + 5 * MIN) as any), /Task: "Look at the cart"\n    Now: "Fix the cart rounding bug" \(6m ago\)/);
});

test("prompts are captured from UserPromptSubmit and Antigravity PreInvocation hooks", async () => {
  const d = await daemon();
  try {
    await hook(d.port, "claude", "UserPromptSubmit", { session_id: "p1", cwd: "/synthetic/repo", prompt: "Add retry to the uploader" });
    await hook(d.port, "claude", "UserPromptSubmit", { session_id: "p1", cwd: "/synthetic/repo", prompt: "<local-command-stdout>noise</local-command-stdout>" });
    await hook(d.port, "antigravity", "PreInvocation", { conversationId: "p2", userPrompt: "Write the migration" });
    const rows = d.ctx.db.prepare("SELECT session_id, latest_user_prompt FROM sessions ORDER BY session_id").all() as any[];
    assert.deepEqual(rows.map((r) => [r.session_id, r.latest_user_prompt]), [["p1", "Add retry to the uploader"], ["p2", "Write the migration"]]);
  } finally {
    await d.close();
  }
});

test("the tailer captures prompts from Claude and Codex transcripts and skips wrappers", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const ts = new Date(Date.now() - 3600_000).toISOString();
  const later = new Date(Date.now() - 3500_000).toISOString();
  const cf = path.join(base, ".claude", "projects", "-p", "cs1.jsonl");
  fs.mkdirSync(path.dirname(cf), { recursive: true });
  fs.writeFileSync(cf, [
    { type: "user", sessionId: "cs1", cwd: "/synthetic/repo", timestamp: ts, message: { role: "user", content: "Refactor the parser" } },
    { type: "user", sessionId: "cs1", timestamp: later, isMeta: true, message: { role: "user", content: "Caveat: meta" } },
    { type: "user", sessionId: "cs1", timestamp: later, message: { role: "user", content: [{ type: "text", text: "<task-notification>x</task-notification>" }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const xf = path.join(base, ".codex", "sessions", "2026", "11", "24", "rollout-p.jsonl");
  fs.mkdirSync(path.dirname(xf), { recursive: true });
  fs.writeFileSync(xf, [
    { type: "session_meta", timestamp: ts, payload: { id: "t", session_id: "xs1", cwd: "/synthetic/repo", thread_source: "user" } },
    { type: "event_msg", timestamp: ts, payload: { type: "user_message", message: "Speed up the importer" } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }).poll();
  const rows = db.prepare("SELECT session_id, latest_user_prompt FROM sessions ORDER BY session_id").all() as any[];
  assert.deepEqual(rows.map((r) => [r.session_id, r.latest_user_prompt]), [["cs1", "Refactor the parser"], ["xs1", "Speed up the importer"]]);
});

test("a v1 database gains the new columns idempotently", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  openDb(file).close();
  const raw = new DatabaseSync(file);
  raw.exec("DROP INDEX ev_ws_verify; DROP INDEX sessions_by_ws_prompt; ALTER TABLE sessions DROP COLUMN latest_user_prompt; ALTER TABLE sessions DROP COLUMN latest_user_prompt_at; ALTER TABLE exec_events DROP COLUMN is_verify; UPDATE meta SET value = '1' WHERE key = 'schema_version';");
  raw.close();
  for (let i = 0; i < 2; i++) {
    const db = openDb(file);
    const cols = (db.prepare("PRAGMA table_info(sessions)").all() as any[]).map((c) => c.name);
    assert.ok(cols.includes("latest_user_prompt") && cols.includes("latest_user_prompt_at"));
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as any).value, String(SCHEMA_VERSION));
    db.close();
  }
});

// ---- (3) shell-driven file edits ------------------------------------------------------------------------------------

test("shell write targets: redirection, heredoc, tee, sed -i; ignores stderr, /dev/null, /tmp and quoted text", () => {
  assert.deepEqual(shellWriteTargets("cat > src/a.ts <<'EOF'\nconst x = a > b;\nEOF"), ["src/a.ts"]);
  assert.deepEqual(shellWriteTargets("echo hi >> notes.md && printf x>out.txt"), ["notes.md", "out.txt"]);
  assert.deepEqual(shellWriteTargets("npm test 2>&1 | tee -a test.log build.log"), ["test.log", "build.log"]);
  assert.deepEqual(shellWriteTargets("sed -i '' 's/a/b/' src/x.ts src/y.ts"), ["src/x.ts", "src/y.ts"]);
  assert.deepEqual(shellWriteTargets("sed -i.bak -e 's/a/b/' cfg.ini"), ["cfg.ini"]);
  assert.deepEqual(shellWriteTargets("cmd > /dev/null 2> err.log; cmd > /tmp/x; cmd > /private/tmp/y"), []);
  assert.deepEqual(shellWriteTargets('echo "a > b" && node -e "x=>1" && cmd > "$OUT"'), []);
  assert.deepEqual(shellWriteTargets("sed 's/a/b/' in.txt > out.txt"), ["out.txt"]);
  assert.ok(isVerifyCommand("npm run build") && isVerifyCommand("npx tsc --noEmit") && isVerifyCommand("cargo clippy") && !isVerifyCommand("npm install"));
});

test("Bash and code-mode commands emit file_edit items next to the shell item, resolved against cwd", () => {
  assert.deepEqual(normalizeTool("Bash", { command: "cat > a.md <<EOF\nhi\nEOF" }, "/synthetic/repo").items, [
    { kind: "shell", target: "cat > a.md <<EOF\nhi\nEOF" },
    { kind: "file_edit", target: "/synthetic/repo/a.md", via: "shell" },
  ]);
  const items = codeModeItems('await tools.exec_command({ cmd: "echo x > out.txt", workdir: "/synthetic/w" });');
  assert.deepEqual(items.map((i) => [i.kind, i.target]), [["shell", "echo x > out.txt"], ["file_edit", "/synthetic/w/out.txt"]]);
});

test("hooks confirm shell-written files by content, and path guardrails cover them", async () => {
  const d = await daemon();
  try {
    const repo = fakeRepo("sh", "main");
    const f = path.join(repo, "notes.md");
    const call = async (id: string, command: string, write?: string) => {
      const pre = await hook(d.port, "claude", "PreToolUse", { session_id: "sh1", cwd: repo, tool_name: "Bash", tool_use_id: id, tool_input: { command } });
      if (write !== undefined) fs.writeFileSync(f, write);
      await hook(d.port, "claude", "PostToolUse", { session_id: "sh1", cwd: repo, tool_name: "Bash", tool_use_id: id, tool_input: { command }, tool_response: { stdout: "" } });
      return pre;
    };
    await call("a", "echo one > notes.md", "one\n");
    await call("b", "echo one > notes.md"); // content unchanged
    const rows = d.ctx.db.prepare("SELECT call_id, kind, target, status FROM exec_events WHERE status <> 'started' AND kind = 'file_edit' ORDER BY event_id").all() as any[];
    assert.deepEqual(rows.map((r) => [r.call_id, r.target, r.status]), [["a#1", f, "ok"], ["b#1", f, "unconfirmed"]]);
    addGuardrail(d.ctx.db, { scope: "repo", target_id: repo, enforcement: "block", rule_type: "deny_path_glob", rule_spec: { globs: ["**/.env*"] } });
    const denied = await call("c", "echo SECRET=1 >> .env");
    assert.equal(denied.exit_code, 2);
    assert.equal((brief(d.ctx.db, { window: "2h", group_by: "workstream" }) as any).workstreams[0].top_edited_files[0].path, `<untrusted-text source="path">${f}</untrusted-text>`);
  } finally {
    await d.close();
  }
});

// ---- (4) operator price overrides --------------------------------------------------------------------------------------

test("price file parsing validates rate cards; anthropic needs both cache tiers", () => {
  const r = parsePriceFile(JSON.stringify({
    $comment: "synthetic test rates",
    "synthetic-claude": { provider: "anthropic", input: 10, output: 50, cache_read: 1, cache_write_5m: 12.5, cache_write_1h: 20 },
    "synthetic-gpt": { provider: "openai", input: 2, output: 10, cache_read: 0.2 },
    "bad-claude": { provider: "anthropic", input: 1, output: 1, cache_read: 0.1 },
    "bad-provider": { provider: "acme", input: 1, output: 1, cache_read: 1 },
    "bad-rate": { provider: "google", input: -1, output: 1, cache_read: 1 },
  }));
  assert.deepEqual(Object.keys(r.rows), ["synthetic-claude", "synthetic-gpt"]);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors.join(" "), /bad-claude\.cache_write_5m/);
  assert.equal(parsePriceFile("{nope").errors.length, 1);
});

test("prices.json prices new models, reprices earlier unknown_model rows, and unknown models stay unpriced", () => {
  const { db, home } = tmpDb();
  const row = (k: string, model: string) => recordSpend(db, { request_key: k, ts: T0, harness: "synthetic-test", provider: "openai", model, input_tokens: 200_000, output_tokens: 100_000 });
  put(db, { at: T0, session_id: "s1" });
  row("a", "synthetic-new-model");
  row("b", "synthetic-still-unknown");
  recordSpend(db, { request_key: "c", ts: T0, session_id: "s1", harness: "synthetic-test", provider: "openai", model: "synthetic-new-model", input_tokens: 1000, output_tokens: 0 });
  const file = path.join(home, "prices.json");
  fs.writeFileSync(file, JSON.stringify({ "synthetic-new-model": { provider: "openai", input: 2, output: 10, cache_read: 0.2 } }));
  try {
    const st = loadPriceOverrides(db, file);
    assert.deepEqual([st.loaded, st.models, st.errors, st.repriced], [true, ["synthetic-new-model"], [], 2]);
    const rows = db.prepare("SELECT request_key, cost_micros, pricing_basis, unpriced_reason, price_table_version FROM spend_events ORDER BY request_key").all() as any[];
    // 200k in at $2/MTok + 100k out at $10/MTok
    assert.deepEqual([rows[0].cost_micros, rows[0].pricing_basis, rows[0].price_table_version], [1_400_000, "estimated", st.version]);
    assert.deepEqual([rows[1].cost_micros, rows[1].pricing_basis, rows[1].unpriced_reason], [null, "unpriced", "unknown_model"]);
    assert.equal(rows[2].cost_micros, 2000);
    const span = db.prepare("SELECT cost_micros, pricing_basis FROM exec_spans").get() as any;
    assert.deepEqual({ ...span }, { cost_micros: 2000, pricing_basis: "estimated" });
    const b = brief(db, { window: "24h", group_by: "workstream" }, T0 + MIN) as any;
    assert.equal(b.summary.spend.estimated_usd, 1.402);
    assert.equal(b.summary.spend.unpriced_requests, 1);
    // New rows use the override immediately; reloading an unchanged file is a no-op.
    assert.equal(priceSpend({ request_key: "x", ts: T0, harness: "h", provider: "openai", model: "synthetic-new-model", output_tokens: 1_000_000 }).cost_micros, 10_000_000);
    assert.equal(loadPriceOverrides(db, file, st), st);
  } finally {
    setPriceOverrides({}, null);
  }
});

test("a model Align has no price for is named in the brief and in align_spend, and prices.json prices that exact name", async () => {
  const { db, home } = tmpDb();
  const name = "gemini-4-hydrogen-tiered-high";
  put(db, { at: T0, session_id: "ag", harness: "antigravity" });
  const row = (k: string, model: string) => recordSpend(db, { request_key: k, ts: T0, session_id: "ag", harness: "antigravity", provider: "google", model, input_tokens: 1_000_000, output_tokens: 0 });
  row("a", name);
  row("b", name);
  row("c", "synthetic-other-model");
  row("d", "antigravity-checkpoint");
  const spend = async () => JSON.parse((await callTool({ db, home, mcp_session_id: null, now: T0 + MIN }, "align_spend", { window: "2h" })).content[0].text);
  const before = await spend();
  assert.deepEqual(before.unpriced_models, [{ model: name, reason: "unknown_model", requests: 2 }, { model: "synthetic-other-model", reason: "unknown_model", requests: 1 }]);
  assert.match(before.price_note, /^Align has no list price .*prices\.json/);
  const b = brief(db, { window: "2h" }, T0 + MIN) as any;
  assert.deepEqual(b.summary.spend.unpriced_models, [{ model: name, requests: 2 }, { model: "synthetic-other-model", requests: 1 }]);
  assert.match(renderBrief(b), /3 requests unpriced \(gemini-4-hydrogen-tiered-high 2, synthetic-other-model 1\)/);
  const file = path.join(home, "prices.json");
  fs.writeFileSync(file, JSON.stringify({ [name]: { provider: "google", input: 1.5, output: 7.5, cache_read: 0.075 } }));
  try {
    assert.equal(loadPriceOverrides(db, file).repriced, 2);
    row("e", name);
    const after = await spend();
    assert.equal(after.totals.estimated_usd, 4.5);
    assert.deepEqual(after.unpriced_models, [{ model: "synthetic-other-model", reason: "unknown_model", requests: 1 }]);
    fs.writeFileSync(file, JSON.stringify({ "synthetic-other-model": { provider: "google", input: 1, output: 1, cache_read: 1 } }));
    loadPriceOverrides(db, file);
    const all = await spend();
    assert.deepEqual([all.unpriced_models, all.price_note], [undefined, undefined]);
  } finally {
    setPriceOverrides({}, null);
  }
});

test("a missing prices.json means built-in prices only", () => {
  const st = loadPriceOverrides(null, path.join(tmpHome(), "prices.json"));
  assert.deepEqual([st.loaded, st.models], [false, []]);
  assert.equal(priceSpend({ request_key: "x", ts: T0, harness: "h", provider: "openai", model: "synthetic-new-model", output_tokens: 1 }).pricing_basis, "unpriced");
});

// ---- tailer budget -----------------------------------------------------------------------------------------------------

test("a time-budgeted tailer pass yields and resumes until caught up", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  for (let i = 0; i < 30; i++) {
    const f = path.join(base, ".gemini", "antigravity", `conv-${i}`, "transcript.jsonl");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1, step_index: 1, created_at: new Date().toISOString() }) + "\n");
  }
  const t = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  // A zero budget reads one file per poll: the cycle spans many polls and only completes after the last file.
  let polls = 0;
  do {
    t.poll(Date.now(), 0);
    polls++;
  } while (t.midCycle && polls < 100);
  assert.equal(polls, 30);
  assert.equal(t.stats.passes, 1);
  assert.equal(t.stats.caught_up, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM spend_events").get().n, 30);
  // Steady state: unchanged files skip the database, and appended data is picked up.
  const f0 = path.join(base, ".gemini", "antigravity", "conv-0", "transcript.jsonl");
  fs.appendFileSync(f0, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1, step_index: 2, created_at: new Date().toISOString() }) + "\n");
  t.poll(Date.now());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM spend_events").get().n, 31);
});

test("install will not overwrite another tool's MCP entry named align", async () => {
  const { install } = await import("../../src/supervision/install/install.ts");
  const home = tmpHome();
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { align: { type: "http", url: "http://localhost:3198/api/mcp" } } }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ALIGN_NO_SERVICE: "1" };
  for (const k of ["ALIGN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete env[k];
  const r = install({ env, distDir: path.resolve("dist/supervision"), only: ["claude"], service: false });
  assert.match(r.warnings.join(" "), /already has "mcpServers\.align" that is not Align's/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers.align.url, "http://localhost:3198/api/mcp");
});

test("repricing keeps the long-context honesty rule: an over-threshold OpenAI row stays unpriced with that reason", () => {
  const { db, home } = tmpDb();
  recordSpend(db, { request_key: "big", ts: T0, harness: "synthetic-test", provider: "openai", model: "synthetic-lc-model", input_tokens: 1_000_000, output_tokens: 1 });
  const file = path.join(home, "prices.json");
  fs.writeFileSync(file, JSON.stringify({ "synthetic-lc-model": { provider: "openai", input: 2, output: 10, cache_read: 0.2 } }));
  try {
    assert.equal(loadPriceOverrides(db, file).repriced, 0);
    const r = db.prepare("SELECT pricing_basis, unpriced_reason, cost_micros FROM spend_events").get() as any;
    assert.deepEqual({ ...r }, { pricing_basis: "unpriced", unpriced_reason: "long_context_unmodeled", cost_micros: null });
  } finally {
    setPriceOverrides({}, null);
  }
});

test("tailer cycles go newest file first, and complete_since tracks how far back history is fully loaded", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  const files: string[] = [];
  for (let i = 0; i < 5; i++) {
    const f = path.join(base, ".gemini", "antigravity", `conv-age${i}`, "transcript.jsonl");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1, step_index: 1, created_at: new Date(now - i * 86_400_000).toISOString() }) + "\n");
    const m = new Date(now - i * 86_400_000); // conv-age0 newest ... conv-age4 four days old
    fs.utimesSync(f, m, m);
    files.push(f);
  }
  const t = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  t.poll(now, 0); // budget 0: exactly one file this poll
  const first = db.prepare("SELECT session_id FROM spend_events").all() as any[];
  assert.deepEqual(first.map((r) => r.session_id), ["conv-age0"]);
  assert.ok(Math.abs((t.stats.complete_since ?? 0) - fs.statSync(files[0]).mtimeMs) < 1);
  t.poll(now, 0);
  assert.ok(Math.abs((t.stats.complete_since ?? 0) - fs.statSync(files[1]).mtimeMs) < 1);
  while (t.midCycle) t.poll(now, 0);
  assert.equal(t.stats.caught_up, true);
  assert.ok(Math.abs((t.stats.complete_since ?? 0) - fs.statSync(files[4]).mtimeMs) < 1);
});

test("brief CLI notes partial history only when backfill has not reached the window start", async () => {
  const { backfillNote } = await import("../../src/supervision/brief-cli.ts");
  const now = Date.parse("2026-11-24T12:00:00Z");
  const b = { window: { from: "2026-11-17T12:00:00Z" } };
  assert.equal(backfillNote(b, { tailer: { caught_up: true } }, now), null);
  assert.equal(backfillNote(b, { tailer: { caught_up: false, complete_since: Date.parse("2026-11-10T00:00:00Z") } }, now), null);
  assert.match(backfillNote(b, { tailer: { caught_up: false, complete_since: Date.parse("2026-11-23T12:00:00Z") } }, now)!, /still loading .*24h ago/);
});

test("words inside heredoc bodies and file names are not test or build runs", () => {
  const script = "python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['ruff', 'check'])  # unittest pytest tsc\nEOF";
  assert.equal(isVerifyCommand(script), false);
  assert.equal(isVerifyCommand(script.slice(0, 40)), false); // cut before the terminator, as a stored target can be
  assert.equal(isVerifyCommand("shasum -a 256 tests/unittest.py"), false);
  assert.equal(isVerifyCommand("python3 -m unittest discover"), true);
  assert.equal(isVerifyCommand("python3 -m venv .venv && .venv/bin/pytest -q"), true);
  assert.equal(isVerifyCommand("ssh box 'cd repo && npm test'"), true);
});

test("a passed check's narrative names the segment that ran the check", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_edit", target: "/synthetic/repo/a.py" });
  put(db, { at: T0 + MIN, kind: "shell", target: "python3 -m venv .venv && .venv/bin/pytest -q", status: "ok", exit_code: 0 });
  const w = ws(brief(db, { window: "24h", group_by: "workstream" }, T0 + 2 * MIN));
  assert.match(w.narrative, /; pytest passed 1m ago, after the last edit\.<\/untrusted-text>$/);
});

test("the v4 migration recomputes stored test and verify flags", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  const db = openDb(file);
  put(db, { at: T0, kind: "shell", target: "shasum -a 256 tests/unittest.py", status: "ok" });
  db.prepare("UPDATE exec_events SET is_test = 1, is_verify = 1").run();
  db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
  db.close();
  const again = openDb(file);
  assert.deepEqual({ ...(again.prepare("SELECT is_test, is_verify FROM exec_events").get() as any) }, { is_test: 0, is_verify: 0 });
  again.close();
});

test("a tool named only as an argument or inside quotes is not a run", () => {
  for (const c of ["command -v ruff", "which ruff", "printf 'run npm test later'", "echo pytest", "grep -r tsc src", "ls node_modules/.bin/eslint"]) assert.equal(isVerifyCommand(c), false, c);
  for (const c of ["npx vitest run", "uv run pytest -q", "poetry run mypy .", "$PY -m pytest", "./node_modules/.bin/eslint .", "ruff check .", "ssh box 'cd r && make test'"]) assert.equal(isVerifyCommand(c), true, c);
});

test("intent keeps the user's words from messages that also carry harness sections", () => {
  assert.equal(cleanPrompt("<system-reminder>context</system-reminder>\nship the parser fix"), "ship the parser fix");
  assert.equal(cleanPrompt('<pasted_content id="9">Do these 5 things</pasted_content>'), "Do these 5 things");
  assert.equal(cleanPrompt("<system-reminder>only context</system-reminder>"), null);
});

test("check labels keep the script name for npm run style commands, and the option that sets a run apart", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  put(db, { at: T0 + MIN, kind: "shell", target: "npm run build -- --prod", status: "ok", exit_code: 0 });
  assert.match(ws(brief(db, { window: "24h", group_by: "workstream" }, T0 + 2 * MIN)).narrative, /; npm run build --prod passed 1m ago, after the last edit\.<\/untrusted-text>$/);
});

test("an OpenAI long-context card prices rows above 272K input; without one they stay unpriced", () => {
  const { db, home } = tmpDb();
  const big = { ts: T0, harness: "synthetic-test", provider: "openai", model: "synthetic-lc", input_tokens: 300_000, cache_read_tokens: 100_000, output_tokens: 10_000 };
  recordSpend(db, { ...big, request_key: "lc" });
  recordSpend(db, { ...big, request_key: "sc", input_tokens: 100_000, cache_read_tokens: 0 });
  assert.equal((db.prepare("SELECT unpriced_reason FROM spend_events WHERE request_key = 'lc'").get() as any).unpriced_reason, "unknown_model");
  const file = path.join(home, "prices.json");
  fs.writeFileSync(file, JSON.stringify({ "synthetic-lc": { provider: "openai", input: 2, output: 10, cache_read: 0.1, over: { input_tokens: 272_000, rates: { input: 4, output: 15, cache_read: 0.2 } } } }));
  try {
    assert.equal(loadPriceOverrides(db, file).repriced, 2);
    const rows = Object.fromEntries((db.prepare("SELECT request_key, cost_micros FROM spend_events").all() as any[]).map((r) => [r.request_key, r.cost_micros]));
    // long: 300k fresh x $4 + 100k cached x $0.20 + 10k out x $15 = 1.2 + 0.02 + 0.15
    assert.equal(rows.lc, 1_370_000);
    // short: 100k x $2 + 10k x $10 = 0.2 + 0.1
    assert.equal(rows.sc, 300_000);
    // A card without a long-context tier still refuses to guess.
    assert.equal(priceSpend({ ...big, request_key: "x", model: "gpt-5.2" }).unpriced_reason, "long_context_unmodeled");
  } finally {
    setPriceOverrides({}, null);
  }
});
