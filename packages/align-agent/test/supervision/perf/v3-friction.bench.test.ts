// Benchmark, acceptance check 3: what Align adds between a coding app's tool call and the first byte of the request
// to the model, when the repository already has its rule and a container is warm. Measured through the MCP server's
// request handler over a SYNTHETIC repository of ordinary size. Run alone (npm run test:supervision:perf), because
// other tests running beside it change the numbers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, afterEach, test } from "node:test";
import { openDb } from "../../../src/supervision/db/open.ts";
import { handleRpc } from "../../../src/supervision/mcp/server.ts";
import { loadRunnerConfig, Runner } from "../../../src/supervision/v3/runner.ts";
import { createRuntime } from "../../../src/supervision/v3/runtime.ts";
import type { V3Runtime } from "../../../src/supervision/v3/runtime.ts";
import { snapshotCounts } from "../../../src/supervision/v3/snapshot.ts";
import { setV3RuntimeForTests } from "../../../src/supervision/v3/tools.ts";
import { makeStack, scratchDir, stopStacks, syntheticRepo, textReply, toolReply } from "../v3-support/stack.ts";
import type { Stack } from "../v3-support/stack.ts";

const scratch = scratchDir("align-v3-friction-");
const savedSwitch = process.env.ALIGN_V3;
afterEach(() => {
  setV3RuntimeForTests(null);
  if (savedSwitch === undefined) delete process.env.ALIGN_V3; else process.env.ALIGN_V3 = savedSwitch;
});
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

const RUNS = 50;
const P50_LIMIT_MS = 1500;
const P95_LIMIT_MS = 4000;
const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";

interface Called { readonly isError?: boolean; readonly out: Record<string, any> }
/** One coding app connected to the MCP server. `calls` counts the tool calls it made. */
async function codingApp(rt: V3Runtime, clientName: string) {
  process.env.ALIGN_V3 = "1";
  setV3RuntimeForTests(rt);
  const db = openDb(path.join(fs.mkdtempSync(path.join(scratch, "agent-")), "align.db"));
  const opened = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "1" } } });
  assert.ok(opened.newSession);
  const session = opened.newSession;
  const counter = { calls: 0 };
  const call = async (name: string, args: object): Promise<Called> => {
    counter.calls++;
    // As the installed daemon serves it: observation mode.
    const { response } = await handleRpc(db, null, session, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, Date.now(), "supervisor", null, true);
    const result = (response as { result: { isError?: boolean; structuredContent?: Record<string, any> } }).result;
    return { isError: result.isError, out: result.structuredContent ?? {} };
  };
  return { call, counter };
}

// ---- Acceptance 3: what Align adds before the model is called ------------------------------------------------------

/** A synthetic project of ordinary size: 600 source files, about 2.4 MB, one of them with an uncommitted edit. */
function ordinaryRepo(): ReturnType<typeof syntheticRepo> {
  const files: Record<string, string> = {};
  for (let i = 0; i < 600; i++) {
    const lines = [`// Synthetic module ${i}.`];
    for (let n = 0; n < 60; n++) lines.push(`export function value${i}_${n}(input: number): number {\n  return input * ${n + 1} + ${i};\n}`);
    files[`src/area${i % 20}/module${i}.ts`] = `${lines.join("\n")}\n`;
  }
  files["src/app.ts"] = APP;
  const repo = syntheticRepo(scratch, files);
  repo.write("src/area3/module3.ts", `${repo.read("src/area3/module3.ts")}export const edited = true;\n`);
  return repo;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
}
function report(label: string, ms: number[]): { p50: number; p95: number } {
  const sorted = [...ms].sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  console.log(`${label}: runs=${ms.length} p50=${p50.toFixed(0)}ms p95=${p95.toFixed(0)}ms max=${sorted.at(-1)!.toFixed(0)}ms`);
  return { p50, p95 };
}

/** Time from the tool call to the moment the first request body reaches the transport, for `runs` warm asks. */
async function overhead(s: Stack, app: Awaited<ReturnType<typeof codingApp>>, runs: number, ask: () => { name: string; args: object },
  replies: () => Stack["replies"], between: () => Promise<void>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    await between();
    let reached = 0;
    const [firstReply, ...rest] = replies();
    s.replies.push(body => { reached = performance.now(); return typeof firstReply === "function" ? firstReply(body) : firstReply; }, ...rest);
    const { name, args } = ask();
    const started = performance.now();
    const result = await app.call(name, args);
    assert.equal(result.out.status, "done", JSON.stringify(result.out).slice(0, 300));
    assert.ok(reached > started);
    out.push(reached - started);
  }
  return out;
}

test(`acceptance 3: a warm review reaches the model in under ${P50_LIMIT_MS} ms at p50 and ${P95_LIMIT_MS} ms at p95, over ${RUNS} runs`, async () => {
  const s = await makeStack(scratch, { limits: { turnsPerConversation: 1000, dailyMicros: 1_000_000_000 } });
  const app = await codingApp(s.rt, "antigravity-client");
  const repo = ordinaryRepo();
  await app.call("align_review", { prompt: "Review the change.", cwd: repo.root }); // the first use, with its window
  const windows = s.helper.calls.length;

  let n = 0;
  const ms = await overhead(s, app, RUNS,
    () => ({ name: "align_review", args: { prompt: `Review the change, pass ${n}.`, cwd: repo.root } }),
    () => [textReply("Looks fine.")],
    async () => { repo.write("src/area3/module3.ts", `${repo.read("src/area3/module3.ts")}export const pass${n++} = ${n};\n`); });
  const { p50, p95 } = report("warm review, 601 files", ms);
  assert.ok(p50 < P50_LIMIT_MS, `p50 was ${p50.toFixed(0)} ms`);
  assert.ok(p95 < P95_LIMIT_MS, `p95 was ${p95.toFixed(0)} ms`);
  assert.equal(s.helper.calls.length, windows, "no window in any warm run");
});

// ---- RULE-4: how long a request takes to reach the approval window -------------------------------------------------
//
// The window must be on screen within 500 ms of the request. The window program is a separate process that a test
// never starts with a challenge it would show: nobody is at the screen to answer it. What is measured here is Align's
// own part, from the tool call to the moment it hands the challenge to the window program. The limits guard that
// part against growing and leave the rest of the 500 ms to the window program. They do not show the 500 ms is met.
// That program's start, up to reading the challenge, is timed in v3-helper-binary.test.ts. Loading the key, building
// the window and putting it in front happen only with a person present: the program reports when it did, and
// `align v3 status` shows the time from the request for the last window.
const WINDOW_RUNS = 30;
const WINDOW_P50_LIMIT_MS = 350;
const WINDOW_P95_LIMIT_MS = 400;

/** Time from the tool call to the challenge being handed to the window program, for one request that needs it. */
async function toWindow(s: Stack, repo: ReturnType<typeof syntheticRepo>, prompt: string, app: Awaited<ReturnType<typeof codingApp>>): Promise<number> {
  let handed = 0;
  const decide = s.helper.decide.bind(s.helper);
  s.helper.decide = async challenge => { handed = performance.now(); return decide(challenge); };
  try {
    // Allow once covers one request and leaves no standing rule, so every request here needs the window.
    s.helper.script("once");
    const started = performance.now();
    const result = await app.call("align_review", { prompt, cwd: repo.root });
    assert.equal(result.out.status, "done", JSON.stringify(result.out).slice(0, 300));
    assert.ok(handed > started, "the window was asked for");
    return handed - started;
  } finally {
    s.helper.decide = decide;
  }
}

test(`RULE-4, first use: the first request in a repository reaches the window program in under ${WINDOW_P50_LIMIT_MS} ms at p50 and ${WINDOW_P95_LIMIT_MS} ms at p95, over ${WINDOW_RUNS} runs`, async () => {
  const s = await makeStack(scratch, { limits: { turnsPerConversation: 1000, dailyMicros: 1_000_000_000 } });
  const repo = ordinaryRepo();
  const worked = snapshotCounts.classified, readBack = snapshotCounts.reused, filesRead = snapshotCounts.filesRead;
  const ms: number[] = [];
  for (let n = 0; n < WINDOW_RUNS; n++) {
    // As on first use: Align holds nothing about this repository, its last commit is one Align has not seen, the
    // session is new, and one file has an edit that is not committed.
    fs.rmSync(path.join(s.rt.cfg.home, "cache"), { recursive: true, force: true });
    repo.git("commit", "-q", "-a", "-m", `Synthetic commit ${n}`);
    repo.write("src/area3/module3.ts", `${repo.read("src/area3/module3.ts")}export const first${n} = ${n};\n`);
    const app = await codingApp(s.rt, "antigravity-client");
    ms.push(await toWindow(s, repo, `Review the change, pass ${n}.`, app));
  }
  assert.equal(s.helper.calls.length, WINDOW_RUNS, "one window for each request");
  assert.deepEqual([snapshotCounts.classified - worked, snapshotCounts.reused - readBack], [WINDOW_RUNS, 0], "every run worked the repository out from nothing");
  assert.equal(snapshotCounts.filesRead - filesRead, WINDOW_RUNS * 601, "by reading each of its files once");
  const { p50, p95 } = report("first use, tool call to window program, 601 files", ms);
  assert.ok(p50 < WINDOW_P50_LIMIT_MS, `p50 was ${p50.toFixed(0)} ms`);
  assert.ok(p95 < WINDOW_P95_LIMIT_MS, `p95 was ${p95.toFixed(0)} ms`);
});

test(`RULE-4, later: a request that needs approval in a repository Align has seen reaches the window program in under ${WINDOW_P50_LIMIT_MS} ms at p50 and ${WINDOW_P95_LIMIT_MS} ms at p95, over ${WINDOW_RUNS} runs`, async () => {
  const s = await makeStack(scratch, { limits: { turnsPerConversation: 1000, dailyMicros: 1_000_000_000 } });
  const app = await codingApp(s.rt, "antigravity-client");
  const repo = ordinaryRepo();
  await toWindow(s, repo, "Review the change.", app); // the first use, measured above
  const ms: number[] = [];
  for (let n = 0; n < WINDOW_RUNS; n++) {
    repo.write("src/area3/module3.ts", `${repo.read("src/area3/module3.ts")}export const pass${n} = ${n};\n`);
    ms.push(await toWindow(s, repo, `Review the change, pass ${n}.`, app));
  }
  assert.equal(s.helper.calls.length, WINDOW_RUNS + 1, "one window for each request");
  const { p50, p95 } = report("later, tool call to window program, 601 files", ms);
  assert.ok(p50 < WINDOW_P50_LIMIT_MS, `p50 was ${p50.toFixed(0)} ms`);
  assert.ok(p95 < WINDOW_P95_LIMIT_MS, `p95 was ${p95.toFixed(0)} ms`);
});

const fixAdd = (from: string, to: string): Stack["replies"] => [
  toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: from, new: to }] }), textReply("Done."),
];

test(`acceptance 3: a warm change reaches the model in under ${P50_LIMIT_MS} ms at p50, tools as a local process, over ${RUNS} runs`, async () => {
  const s = await makeStack(scratch, { localRunner: true, limits: { turnsPerConversation: 1000, dailyMicros: 1_000_000_000 } });
  const app = await codingApp(s.rt, "antigravity-client");
  const repo = ordinaryRepo();
  await app.call("align_review", { prompt: "Review the change.", cwd: repo.root });

  let n = 0;
  const ms = await overhead(s, app, RUNS,
    () => ({ name: "align_change", args: { instruction: `Flip the operator, pass ${n}.`, cwd: repo.root, paths: ["src/app.ts", "src/area3"] } }),
    () => fixAdd(n % 2 ? "a - b" : "a + b", n++ % 2 ? "a + b" : "a - b"),
    async () => { await s.rt.runner().whenWarm(); });
  const { p50, p95 } = report("warm change, local process", ms);
  assert.ok(p50 < P50_LIMIT_MS, `p50 was ${p50.toFixed(0)} ms`);
  assert.ok(p95 < P95_LIMIT_MS, `p95 was ${p95.toFixed(0)} ms`);
});

const runnerConfig = (() => { try { return loadRunnerConfig(path.join(scratch, "probe")); } catch { return null; } })();
const sealedProbe = runnerConfig ? new Runner(runnerConfig) : null;
const available = sealedProbe !== null && (() => { try { return sealedProbe.imagePresent(); } catch { return false; } })();
const required = process.env.ALIGN_V3_RUNNER_REQUIRED === "1";

test(`acceptance 3: a warm change reaches the model in under ${P50_LIMIT_MS} ms at p50 with the sealed container, over ${RUNS} runs`,
  { skip: !available && !required ? "no container runtime with the pinned image" : false, timeout: 600_000 }, async () => {
    assert.ok(available, "ALIGN_V3_RUNNER_REQUIRED=1 but the container runtime or the pinned image is missing");
    const base = await makeStack(scratch, { limits: { turnsPerConversation: 1000, dailyMicros: 1_000_000_000 } });
    const rt = createRuntime({
      env: { ...process.env, ALIGN_HOME: path.dirname(base.home), ALIGN_V3: "1" },
      helper: base.helper, transport: base.transport, notify: () => {},
      // The environment can lower the daily limit and never raise it, so the bench raises it in process, as its other
      // cases do. Everything else is as a daemon reads it.
      configure: cfg => Object.freeze({ ...cfg, limits: Object.freeze({ ...cfg.limits, dailyMicros: 1_000_000_000 }) }),
    });
    const app = await codingApp(rt, "antigravity-client");
    const repo = ordinaryRepo();
    try {
      await app.call("align_review", { prompt: "Review the change.", cwd: repo.root });
      rt.runner().warm(); // what the daemon does when it starts
      let n = 0;
      const ms = await overhead(base, app, RUNS,
        () => ({ name: "align_change", args: { instruction: `Flip the operator, pass ${n}.`, cwd: repo.root, paths: ["src/app.ts", "src/area3"] } }),
        () => fixAdd(n % 2 ? "a - b" : "a + b", n++ % 2 ? "a + b" : "a - b"),
        async () => { await rt.runner().whenWarm(); });
      const { p50, p95 } = report("warm change, sealed container", ms);
      assert.ok(p50 < P50_LIMIT_MS, `p50 was ${p50.toFixed(0)} ms`);
      assert.ok(p95 < P95_LIMIT_MS, `p95 was ${p95.toFixed(0)} ms`);
    } finally {
      assert.deepEqual(rt.runner().stopAll(), { confirmed: true, remaining: [] });
    }
  });
