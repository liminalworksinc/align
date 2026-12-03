// Align v0.2.2 tests. All sessions, prompts, files and process output are SYNTHETIC; no harness process or network call
// is ever made (wake transports are mocked).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { put, tmpDb, tmpHome, T0, MIN } from "./helpers.ts";
import { brief, BRIEF_MAX_CHARS } from "../../src/supervision/engine/brief.ts";
import { createProject } from "../../src/supervision/engine/projects.ts";
import { recordPrompt } from "../../src/supervision/engine/ingest.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import { outcomeTail, looksLikeCode } from "../../src/supervision/engine/outcomes.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { pushMessage, pushWithin, RELAY_FLAGS, RELAY_TIMEOUT_MS, type WakeDeps } from "../../src/supervision/engine/wake.ts";
import { tildePaths } from "../../src/supervision/engine/status.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";

// ---- 1. Project scoping and a readable brief -------------------------------------------------------------------------

function twoProjects() {
  const { db } = tmpDb();
  const now = T0 + 30 * MIN;
  put(db, { at: T0, session_id: "a", repo_root: "/synthetic/alpha", git_branch: "main", kind: "file_edit", target: "/synthetic/alpha/a.ts" });
  put(db, { at: T0, session_id: "b", repo_root: "/synthetic/beta", git_branch: "main", kind: "file_edit", target: "/synthetic/beta/b.ts" });
  put(db, { at: T0, session_id: "c", repo_root: "/synthetic/gamma", git_branch: "main", kind: "file_edit", target: "/synthetic/gamma/c.ts" });
  createProject(db, { project_id: "alpha", label: "Alpha", description: "x", workstream_ids: ["alpha@main"] }, "human", T0);
  createProject(db, { project_id: "beta", label: "Beta", description: "x", workstream_ids: ["beta@main"] }, "human", T0);
  for (const sid of ["a", "b"]) {
    recordSpend(db, { request_key: `r-${sid}`, ts: T0, session_id: sid, harness: "synthetic-test", provider: "anthropic", model: "claude-sonnet-5-5", output_tokens: 1000 });
  }
  return { db, now };
}

test("filter.project_id scopes align_brief, align_spend and align_exec_log; unclassified is a project id too", async () => {
  const { db, now } = twoProjects();
  const b = brief(db, { window: "2h", filter: { project_id: "alpha" } }, now) as any;
  assert.deepEqual(b.workstreams.map((w: any) => w.id), ["alpha"]);
  assert.equal(b.summary.sessions.total, 1);
  assert.equal(b.unclassified_workstreams, undefined);
  const un = brief(db, { window: "2h", filter: { project_id: "unclassified" } }, now) as any;
  assert.deepEqual(un.workstreams.map((w: any) => w.id), ["unclassified"]);
  assert.deepEqual(un.unclassified_workstreams, ["gamma@main"]);
  const ctx = { db, home: null, mcp_session_id: null, now };
  const spend = JSON.parse((await callTool(ctx, "align_spend", { window: "2h", group_by: "session", filter: { project_id: "beta" } })).content[0].text);
  assert.deepEqual(spend.groups.map((g: any) => g.key), ["b"]);
  const log = JSON.parse((await callTool(ctx, "align_exec_log", { project_id: "alpha", window: "2h" })).content[0].text);
  assert.ok(log.events.length > 0 && log.events.every((e: any) => e.session_id === "a"));
});

test("a scoped brief keeps its own since_last_brief watermark", () => {
  const { db, now } = twoProjects();
  brief(db, { window: "2h", viewer: "v" }, now);
  brief(db, { window: "2h", viewer: "v", filter: { project_id: "alpha" } }, now);
  db.prepare("UPDATE sessions SET idle_since = ? WHERE session_id = 'b'").run(now + MIN);
  const scoped = brief(db, { window: "2h", viewer: "v", filter: { project_id: "alpha" } }, now + 2 * MIN) as any;
  assert.equal(scoped.since_last_brief, undefined); // beta went idle; not this project's news
  const all = brief(db, { window: "2h", viewer: "v" }, now + 2 * MIN) as any;
  assert.deepEqual(all.since_last_brief.went_idle.map((x: any) => x.session_id), ["b"]);
});

test("all 8 active projects stay in a crowded brief: detail and long prompts are trimmed first", () => {
  const { db } = tmpDb();
  const now = T0 + 30 * MIN;
  const long = `Please refactor ${os.homedir()}/synthetic/src/module.ts so the importer retries on 429s and records every attempt in the log; ` + "also keep the old behaviour behind a flag ".repeat(6);
  for (let p = 0; p < 8; p++) {
    for (let k = 0; k < 6; k++) {
      put(db, { at: T0 + k * MIN, session_id: `s${p}`, repo_root: `/synthetic/project-with-a-long-name-${p}`, git_branch: "main", kind: "file_edit", target: `/synthetic/project-with-a-long-name-${p}/src/deeply/nested/folder/file-number-${k}.ts` });
      put(db, { at: T0 + k * MIN + 1000, session_id: `s${p}`, repo_root: `/synthetic/project-with-a-long-name-${p}`, git_branch: "main", kind: "shell", target: `npm run some-long-script-name-${k} -- --flag value`, status: "error", error: "x".repeat(200) });
    }
    recordPrompt(db, `s${p}`, `First goal for project ${p}: ${long}`, T0);
    recordPrompt(db, `s${p}`, `Latest pivot for project ${p}: ${long}`, T0 + 10 * MIN);
    createProject(db, { project_id: `p${p}`, label: `Project ${p}`, description: "synthetic", workstream_ids: [`project-with-a-long-name-${p}@main`] }, "human", T0);
  }
  const b = brief(db, { window: "2h" }, now) as any;
  assert.equal(b.workstreams.length, 8, `trimmed: ${JSON.stringify(b.trimmed_to_fit)}`);
  assert.ok(JSON.stringify(b).length <= BRIEF_MAX_CHARS);
  assert.ok(!(b.trimmed_to_fit ?? []).some((t: string) => t.startsWith("workstreams")));
  const order: string[] = b.trimmed_to_fit;
  assert.ok(order.includes("goal_and_pivot<=140"));
  for (const w of b.workstreams) {
    const inner = /^<untrusted-text[^>]*>([\s\S]*)<\/untrusted-text>$/.exec(w.latest_pivot)![1];
    assert.ok(inner.length <= 140, `${inner.length}`);
    assert.ok(!inner.includes(os.homedir()));
  }
  assert.equal(tildePaths(`${os.homedir()}/x and ${os.homedir()}/y`), "~/x and ~/y");
});

// ---- 2. Wake: relay flags, claude agents retries, slow pushes ----------------------------------------------------------

function deps(over: Partial<WakeDeps> & { agentsResults?: { code: number; stdout: string; stderr: string }[] } = {}) {
  const runs: string[][] = [];
  const results = [...(over.agentsResults ?? [])];
  const d: WakeDeps = {
    env: {},
    run: over.run ?? (async (cmd, args) => {
      runs.push([cmd, ...args]);
      if (args[0] === "agents") return results.shift() ?? { code: 0, stdout: "[]", stderr: "" };
      return { code: 0, stdout: JSON.stringify({ result: "SENT", usage: { input_tokens: 10, output_tokens: 1 } }), stderr: "" };
    }),
    start: over.start ?? (async () => ({ ok: true, note: "running" })),
    post: over.post ?? (async () => ({ status: 200 })),
  };
  return { d, runs };
}

function claudeMessage(db: any, session: string, status: string) {
  put(db, { at: Date.now(), session_id: session, harness: "claude-code", cwd: "/synthetic/repo" });
  db.prepare("UPDATE sessions SET status = ? WHERE session_id = ?").run(status, session);
  return steer(db, { target: { session_id: session }, mode: "next_turn", message: "Please rebase.", force: true }).messages[0];
}

test("the relay loads no MCP servers, skills or hooks, and the prompt stays the last argument", async () => {
  const { db } = tmpDb();
  const agents = JSON.stringify([{ sessionId: "r1", kind: "interactive", status: "idle", name: "repo-r1" }]);
  const { d, runs } = deps({ agentsResults: [{ code: 0, stdout: agents, stderr: "" }] });
  const r = await pushMessage(db, claudeMessage(db, "r1", "idle"), d);
  assert.equal(r.delivery_state, "pushed_live");
  const relay = runs.find((x) => x[1] === "-p")!;
  for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(relay.includes(flag), flag);
  const i = relay.indexOf("--mcp-config");
  assert.equal(relay[i + 1], '{"mcpServers":{}}');
  assert.ok(relay[i + 2].startsWith("--")); // a flag ends the variadic --mcp-config list
  assert.match(relay[relay.length - 1], /session named "repo-r1"/);
  assert.deepEqual(JSON.parse(relay[relay.length - 2]), { crossSessionInbound: "refuse", disableAllHooks: true });
  assert.ok(RELAY_FLAGS.length > 0);
});

test("claude agents --json: one retry on failure, and the receipt says why when both attempts fail", async () => {
  const { db } = tmpDb();
  const ok = JSON.stringify([{ sessionId: "t1", kind: "interactive", status: "busy", name: "x" }]);
  let w = deps({ agentsResults: [{ code: 1, stdout: "", stderr: "transient" }, { code: 0, stdout: ok, stderr: "" }] });
  assert.equal((await pushMessage(db, claudeMessage(db, "t1", "active"), w.d)).delivery_state, "queued_for_busy_turn");
  assert.equal(w.runs.filter((x) => x[1] === "agents").length, 2);
  w = deps({ agentsResults: [{ code: 1, stdout: "", stderr: "boom one" }, { code: 143, stdout: "", stderr: "Terminated\nby signal" }] });
  const bin = path.join(tmpHome(), "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  w.d.env = { PATH: bin };
  const r = await pushMessage(db, claudeMessage(db, "t2", "idle"), w.d);
  assert.equal(r.delivery_state, "queued_target_idle");
  assert.match(r.note!, /failed twice \(exit 143: Terminated by signal\)/);
});

test("a slow push answers 'waking' within the wait and records its final state when it finishes", async () => {
  const { db } = tmpDb();
  const agents = JSON.stringify([{ sessionId: "s1", kind: "interactive", status: "idle", name: "slow-one" }]);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { d } = deps({
    run: async (_cmd, args) => {
      if (args[0] === "agents") return { code: 0, stdout: agents, stderr: "" };
      await gate;
      return { code: 0, stdout: JSON.stringify({ result: "SENT", usage: { input_tokens: 10, output_tokens: 1 } }), stderr: "" };
    },
  });
  const m = claudeMessage(db, "s1", "idle");
  const r = await pushWithin(db, m, d, Date.now(), 50);
  assert.equal(r.delivery_state, "waking");
  assert.equal((db.prepare("SELECT status, delivery_state FROM mailbox_messages WHERE message_id = ?").get(m.message_id) as any).delivery_state, "waking");
  release();
  for (let i = 0; i < 50 && (db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(m.message_id) as any).status !== "delivered"; i++) await new Promise((x) => setTimeout(x, 10));
  assert.deepEqual({ ...(db.prepare("SELECT status, delivery_state FROM mailbox_messages WHERE message_id = ?").get(m.message_id) as any) }, { status: "delivered", delivery_state: "pushed_live" });
  // A fast push answers with its real state.
  const fast = deps({ agentsResults: [{ code: 0, stdout: JSON.stringify([{ sessionId: "s2", kind: "interactive", status: "busy", name: "b" }]), stderr: "" }] });
  assert.equal((await pushWithin(db, claudeMessage(db, "s2", "active"), fast.d, Date.now(), 5000)).delivery_state, "queued_for_busy_turn");
});

test("mcp-stdio waits longer than the relay can take", () => {
  const src = fs.readFileSync(path.resolve("src/supervision/mcp-stdio.ts"), "utf8");
  const ms = Number(/timeout: (\d[\d_]*) \}/.exec(src)![1].replace(/_/g, ""));
  assert.ok(ms > RELAY_TIMEOUT_MS, `${ms}`);
});

// ---- 4. Signal hygiene -------------------------------------------------------------------------------------------------

test("outcome tails skip printed source code", () => {
  assert.equal(looksLikeCode('test("verification_state follows exit statuses only", () => {'), true);
  assert.equal(looksLikeCode("src/engine/status.ts:42: if (failed) return null;"), true);
  assert.equal(looksLikeCode("ℹ pass 135"), false);
  assert.equal(looksLikeCode("Tests: 3 failed, 97 passed, 100 total"), false);
  const out = 'Tests: 3 failed, 97 passed, 100 total\ntest("adds error when exit code is 1", () => {\n  assert.equal(code, 1);\n});\n';
  assert.equal(outcomeTail(out), "Tests: 3 failed, 97 passed, 100 total");
  assert.equal(outcomeTail('it("fails ok", () => {\n  expect(x).toBe(1);\n'), null);
});

test("Antigravity checkpoints are reported apart from unpriced requests, never as $0", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "ag", harness: "antigravity" });
  recordSpend(db, { request_key: "ck", ts: T0, session_id: "ag", harness: "antigravity", provider: "google", model: "antigravity-checkpoint", input_tokens: 3000, output_tokens: 2000, cache_read_tokens: 100 });
  recordSpend(db, { request_key: "un", ts: T0, session_id: "ag", harness: "antigravity", provider: "google", model: "synthetic-unknown-model", input_tokens: 10, output_tokens: 10 });
  const s = (brief(db, { window: "2h" }, T0 + MIN) as any).summary.spend;
  assert.equal(s.unpriced_requests, 1);
  assert.equal(s.checkpoint_requests, 1);
  assert.deepEqual(s.checkpoint_tokens, { input: 3000, output: 2000, cache_read: 100 });
  assert.equal(s.requests, 1);
  assert.equal((db.prepare("SELECT pricing_basis FROM spend_events WHERE request_key = 'ck'").get() as any).pricing_basis, "unpriced");
});

// ---- 3. No event-loop stalls -------------------------------------------------------------------------------------------

test("pollAsync discovers asynchronously and reads every file, yielding between files", async () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    const f = path.join(base, ".claude", "projects", "-synthetic", `sess-${i}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ type: "user", sessionId: `sess-${i}`, cwd: "/synthetic/repo", timestamp: new Date(now - MIN).toISOString(), message: { role: "user", content: `synthetic prompt ${i}` } }) + "\n");
  }
  const t = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  await t.discoverAsync(now);
  assert.equal(t.stats.files, 3);
  // Count event-loop turns while the poll runs: one file per slice, with a yield between slices.
  let turns = 0;
  let spinning = true;
  const spin = () => {
    turns++;
    if (spinning) setImmediate(spin);
  };
  setImmediate(spin);
  const r = await t.pollAsync(now, 5000);
  spinning = false;
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as any).n, 3);
  assert.equal(r.more, false);
  assert.equal(t.midCycle, false);
  assert.ok(turns >= 2, `the event loop ran ${turns} times during the poll`);
});
