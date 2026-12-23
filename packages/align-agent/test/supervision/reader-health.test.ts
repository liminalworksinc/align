// The log reader: workflow subagent logs, file listings that never answer, and what is said when reading stops.
// All logs and sessions are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { daemon, request, tmpDb, tmpHome } from "./helpers.ts";
import { backfillNote, callAlignTool } from "../../src/supervision/brief-cli.ts";
import { doctor } from "../../src/supervision/install/doctor.ts";
import { recordExchange } from "../../src/supervision/proxy.ts";
import { Tailer, type TailerOptions } from "../../src/supervision/workers/tailer.ts";
import { ingestNote, readerFault, READER_SILENT_MS } from "../../src/supervision/workers/tailer-health.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { loadPriceOverrides } from "../../src/supervision/spend/overrides.ts";

const SID = "aaaaaaaa-1111-4222-8333-444444444444";
const usage = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const line = (id: string, extra: object = {}, u: object = usage, ts = new Date().toISOString()) =>
  JSON.stringify({ type: "assistant", sessionId: SID, cwd: "/synthetic/repo", requestId: id, timestamp: ts, message: { id: `msg_${id}`, model: "claude-opus-5-6", stop_reason: "end_turn", content: [], usage: u }, ...extra }) + "\n";
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text);
};
const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "condition not reached in time");
};
function setup(opts?: TailerOptions) {
  const { db } = tmpDb();
  const base = tmpHome();
  const claudeDir = path.join(base, ".claude");
  const t = new Tailer(db, { claudeDir, codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }, opts);
  const spend = () => db.prepare("SELECT request_key, session_id, query_source, cost_micros, pricing_basis FROM spend_events ORDER BY request_key").all().map((r) => ({ ...r })) as any[];
  return { db, base, claudeDir, project: path.join(claudeDir, "projects", "-p"), t, spend };
}
const never = async function* (): AsyncIterable<string> {
  await new Promise(() => {});
};

for (const mode of ["poll", "pollAsync"] as const) {
  test(`requests made by workflow subagents are counted under their session (${mode})`, async () => {
    const s = setup();
    write(path.join(s.project, `${SID}.jsonl`), line("req_main"));
    write(path.join(s.project, SID, "subagents", "agent-a1.jsonl"), line("req_sub", { isSidechain: true }));
    const wf = path.join(s.project, SID, "subagents", "workflows", "wf_0a1b2c-3d4");
    write(path.join(wf, "agent-b2.jsonl"), line("req_wf", { isSidechain: true }));
    write(path.join(wf, "journal.jsonl"), JSON.stringify({ type: "started", agentId: "b2" }) + "\n");
    await s.t[mode]();
    await s.t[mode]();
    assert.deepEqual(s.spend().map((r) => [r.request_key, r.session_id, r.query_source, r.cost_micros]), [
      ["claude-code:req_main", SID, "main", 24_000],
      ["claude-code:req_sub", SID, "subagent", 24_000],
      ["claude-code:req_wf", SID, "subagent", 24_000],
    ]);
    assert.equal(s.t.stats.files, 3, "the workflow journal is not a session log");
  });
}

test("Antigravity logs of the app, the command line and the editor are read; project copies in scratch are not walked", async () => {
  const s = setup();
  const step = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date().toISOString(), model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 0, output_tokens: 1000 }) + "\n";
  for (const app of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
    write(path.join(s.base, ".gemini", app, "brain", `conv-${app}`, ".system_generated", "logs", "transcript.jsonl"), step);
    write(path.join(s.base, ".gemini", app, "brain", `conv-${app}`, "scratch", "copy", "a", "transcript.jsonl"), step.replace(":1,", ":2,"));
  }
  await s.t.pollAsync();
  assert.deepEqual(s.spend().map((r) => [r.session_id, r.cost_micros]).sort(), [["conv-antigravity", 18_000], ["conv-antigravity-cli", 18_000], ["conv-antigravity-ide", 18_000]]);
  const { antigravityAdapter } = await import("../../src/adapters/antigravity.ts");
  const found = antigravityAdapter.discoverTranscripts({ antigravityDir: path.join(s.base, ".gemini", "antigravity") } as any, 0);
  assert.equal(found.length, 3, "workspace metering finds the same three");
});

test("a file listing that never answers does not stop the reader, is reported, and is used when it answers", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let hold = false;
  const logged: string[] = [];
  const s = setup({
    scanLimitMs: 500, scanRetryMs: 60_000, log: (l) => logged.push(l),
    glob: async function* (p) {
      if (hold && p.includes("subagents")) await held;
      yield* fs.promises.glob(p);
    },
  });
  const main = path.join(s.project, `${SID}.jsonl`);
  write(main, line("req_1"));
  await s.t.pollAsync();
  assert.equal(s.t.stats.caught_up, true);
  hold = true;
  write(main, line("req_2"));
  write(path.join(s.project, SID, "subagents", "agent-x.jsonl"), line("req_sub"));
  const later = Date.now() + 61_000;
  await s.t.pollAsync(later);
  assert.deepEqual(s.spend().map((r) => r.request_key), ["claude-code:req_1", "claude-code:req_2"], "the other logs are still read");
  assert.deepEqual(s.t.stats.stuck, [{ path: path.join(s.claudeDir, "projects"), since: later }]);
  assert.match(ingestNote(s.t.stats, 0, Date.now())!, /cannot list .*projects .*missing/);
  assert.equal(logged.length, 1);
  release();
  await until(() => s.t.stats.stuck.length === 0);
  await s.t.pollAsync(later + 1);
  assert.equal(s.spend().length, 3, "the late answer is used");
  assert.equal(ingestNote(s.t.stats, 0, Date.now()), null);
  assert.match(logged[1], /answers again/);
});

test("listings that never answer are retried, but never more than three are left waiting", async () => {
  let calls = 0;
  const s = setup({ scanLimitMs: 5, scanRetryMs: 1, glob: () => (calls++, never()) });
  let now = Date.now();
  for (let i = 0; i < 4; i++) await s.t.pollAsync((now += 61_000));
  assert.equal(calls, 3);
  assert.equal(s.t.stats.caught_up, false, "nothing was listed, so nothing is caught up");
  assert.ok(s.t.stats.stuck.length >= 3);
});

test("a listing whose answer was lost is asked for again and then clears", async () => {
  let lost = false;
  const s = setup({ scanLimitMs: 500, scanRetryMs: 1000, glob: (p) => (!lost && p.endsWith(path.join("*", "*.jsonl")) && p.includes(".claude") ? ((lost = true), never()) : fs.promises.glob(p)) });
  write(path.join(s.project, `${SID}.jsonl`), line("req_1"));
  const now = Date.now();
  await s.t.pollAsync(now);
  assert.equal(s.spend().length, 0);
  await s.t.pollAsync(now + 61_000);
  assert.equal(s.spend().length, 1);
  assert.deepEqual(s.t.stats.stuck, []);
});

test("the running service keeps metering past a stuck listing, says so in health and doctor, and still closes", async () => {
  const home = tmpHome();
  const claudeDir = path.join(home, ".claude");
  const file = path.join(claudeDir, "projects", "-p", `${SID}.jsonl`);
  write(file, line("req_1"));
  const d = await daemon({
    workers: true, tailMs: 20, roots: { claudeDir, codexHome: path.join(home, ".codex"), geminiDir: path.join(home, ".gemini") },
    tailer: { scanLimitMs: 500, glob: (p) => (p.includes(".codex") ? never() : fs.promises.glob(p)) },
  } as any);
  const count = () => (d.ctx.db.prepare("SELECT COUNT(*) AS n FROM spend_events").get() as any).n;
  await until(() => count() === 1);
  write(file, line("req_2"));
  await until(() => count() === 2);
  const h = JSON.parse((await request(d.port, "GET", "/health")).text);
  assert.equal(h.tailer.stuck.length, 1);
  assert.match(backfillNote({ window: { from: new Date().toISOString() } }, h)!, /cannot list .*sessions/);
  for (const name of ["align_brief", "align_spend"]) {
    const answer = await callAlignTool(d.port, name, { window: "2h" });
    assert.match(answer.ingest_note, /cannot list .*sessions/, `${name} says so to an agent too`);
  }
  const logs = (await doctor({ env: { ...process.env, HOME: home, ALIGN_HOME: d.ctx.layout.home }, port: d.port })).find((c) => c.name === "logs")!;
  assert.equal(logs.level, "fail");
  assert.match(logs.detail, /cannot list/);
  const t = Date.now();
  await d.close();
  assert.ok(Date.now() - t < 5000, "close does not wait for the file system");
});

test("closing during a stuck listing ends the wait", async () => {
  const s = setup({ scanLimitMs: 60_000, glob: never });
  const p = s.t.pollAsync();
  setTimeout(() => s.t.stop(), 20);
  await p;
});

test("a stopped reader, unreadable files and a missing reader are all said out loud", async () => {
  const now = Date.now();
  const fine = { caught_up: true, last_poll_at: now, stuck: [], failed_files: 0 };
  assert.equal(readerFault(fine, now), null);
  assert.match(readerFault({ ...fine, last_poll_at: now - READER_SILENT_MS - 1 }, now)!, /stopped .*missing.*Restart/);
  assert.match(readerFault(null, now)!, /off/);
  assert.equal(readerFault({ caught_up: true }, now), null, "a service from before these fields says nothing");
  const s = setup();
  const file = path.join(s.project, `${SID}.jsonl`);
  write(file, line("req_1"));
  fs.chmodSync(file, 0o000);
  await s.t.pollAsync();
  assert.equal(s.t.stats.caught_up, false);
  assert.match(readerFault(s.t.stats)!, /1 log file could not be read \(EACCES\)/);
  fs.chmodSync(file, 0o600);
  await s.t.pollAsync();
  assert.equal(readerFault(s.t.stats), null);
  assert.equal(s.spend().length, 1);
});

test("a Claude Code request seen by both the proxy and the log is one row, in either order", () => {
  const exchange = (db: any, id: string, text: string | null) =>
    recordExchange(db, "anthropic", "/v1/messages", { "x-align-harness": "claude-code", "x-align-session": SID }, { model: "claude-opus-5-6" }, 200, "application/json",
      text ?? "{", text === null, Date.now(), Date.now(), id);
  const body = JSON.stringify({ id: "msg_x", model: "claude-opus-5-6", usage, content: [] });
  for (const order of ["proxy first", "log first", "capture cut short"]) {
    const s = setup();
    const log = () => (write(path.join(s.project, `${SID}.jsonl`), line("req_x")), s.t.poll());
    if (order === "log first") log(), exchange(s.db, "req_x", body);
    else exchange(s.db, "req_x", order === "proxy first" ? body : null), log();
    assert.deepEqual(s.spend().map((r) => [r.request_key, r.cost_micros]), [["claude-code:req_x", 24_000]], order);
    assert.equal((s.db.prepare("SELECT SUM(requests) AS n FROM rollup_spend").get() as any).n, 1, `${order}: daily totals`);
  }
});

test("the log's row replaces the proxy's, with the session, workstream and subagent only the log knows", () => {
  const s = setup();
  const body = JSON.stringify({ id: "msg_x", model: "claude-opus-5-6", usage, content: [] });
  const seen = (id: string, user_id: string) =>
    recordExchange(s.db, "anthropic", "/v1/messages", { "user-agent": "claude-cli/2" }, { model: "claude-opus-5-6", metadata: { user_id } }, 200, "application/json", body, false, Date.now(), Date.now(), id);
  assert.equal(seen("req_1", `user_ab_account__session_${SID}`)?.session_id, SID);
  assert.equal(seen("req_2", JSON.stringify({ device_id: "d", session_id: SID }))?.session_id, SID);
  const other = seen("req_3", "none")!.session_id;
  assert.notEqual(other, SID);
  const agent = path.join(s.project, SID, "subagents", "agent-a.jsonl");
  write(agent, line("req_2", { isSidechain: true }));
  fs.utimesSync(agent, new Date(), new Date(Date.now() - 60_000)); // the main log is written last and read first
  write(path.join(s.project, `${SID}.jsonl`), line("req_1") + line("req_3"));
  s.t.poll();
  assert.deepEqual(s.spend().map((r) => [r.request_key, r.session_id, r.query_source]), [["claude-code:req_1", SID, "main"], ["claude-code:req_2", SID, "subagent"], ["claude-code:req_3", SID, "main"]]);
  assert.deepEqual(s.db.prepare("SELECT DISTINCT workstream_id AS w FROM spend_events").all().map((r: any) => r.w), ["repo@nogit"]);
  assert.deepEqual({ ...(s.db.prepare("SELECT SUM(requests) AS n, SUM(micros) AS c FROM rollup_spend").get() as any) }, { n: 3, c: 72_000 });
});

test("fast mode is priced from the log, and a later repricing keeps it", () => {
  const s = setup();
  write(path.join(s.project, `${SID}.jsonl`), line("req_f", {}, { ...usage, speed: "fast" }) + line("req_s", {}, { ...usage, speed: "standard" }));
  s.t.poll();
  assert.deepEqual(s.spend().map((r) => r.cost_micros), [48_000, 24_000]);
  recordSpend(s.db, { request_key: "old", ts: Date.now(), harness: "claude-code", provider: "anthropic", model: "claude-opus-5-6", input_tokens: 1000, output_tokens: 1000, source: "claude-code:transcript:fast", force_unpriced: "unknown_model" });
  loadPriceOverrides(s.db, path.join(s.base, "no-prices.json"));
  assert.equal(s.spend().find((r) => r.request_key === "old").cost_micros, 48_000);
});

test("a request seen by the proxy alone is priced for fast mode and US-only inference, streamed or not", () => {
  const s = setup();
  const seen = (id: string, over: object, streamed: boolean) => {
    const message = { id: `msg_${id}`, model: "claude-opus-5-6", usage: { ...usage, ...over }, content: [] };
    const body = streamed ? `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message })}\n\n` : JSON.stringify(message);
    recordExchange(s.db, "anthropic", "/v1/messages", { "user-agent": "other-app/1" }, { model: "claude-opus-5-6" }, 200, streamed ? "text/event-stream" : "application/json", body, false, Date.now(), Date.now(), id);
    return s.spend().at(-1).cost_micros;
  };
  for (const streamed of [false, true]) {
    assert.deepEqual([{}, { speed: "fast" }, { inference_geo: "us" }, { inference_geo: "global" }].map((over, i) => seen(`req_${streamed}_${i}`, over, streamed)), [24_000, 48_000, 26_400, 24_000], streamed ? "streamed" : "whole");
  }
});
