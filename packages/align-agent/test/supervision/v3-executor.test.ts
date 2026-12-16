// The executor program that runs inside the sealed container, run here as a plain local process in a temporary folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { executorArgv } from "../../src/supervision/v3/executor.ts";
import { RunnerSession } from "../../src/supervision/v3/runner.ts";
import type { RunnerConfig } from "../../src/supervision/v3/runner.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-executor-"));
const sessions: RunnerSession[] = [];
after(async () => {
  for (const s of sessions) await s.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function executor(): { session: RunnerSession; root: string } {
  const root = fs.mkdtempSync(path.join(scratch, "work-"));
  const fake: RunnerConfig = { docker: "unused", host: null, image: "unused", memoryMb: 0, cpus: 0, pids: 0, workMb: 0, home: scratch };
  const [, ...args] = executorArgv();
  const session = new RunnerSession(fake, () => {}, { command: process.execPath, args, env: { PATH: process.env.PATH ?? "", ALIGN_EXECUTOR_ROOT: root } });
  sessions.push(session);
  return { session, root };
}

type Ran = { ok: boolean; exit_code: number | null; timed_out: boolean; output: string };
async function timed(session: RunnerSession, command: string, timeoutMs: number): Promise<{ r: Ran; ms: number }> {
  const started = performance.now();
  const r = await session.request("run", { command, timeout_ms: timeoutMs }, 30_000) as unknown as Ran;
  return { r, ms: performance.now() - started };
}

test("a command that leaves a job running in the background answers when the shell exits, and is not reported as timed out", async () => {
  const { session } = executor();
  const { r, ms } = await timed(session, "sleep 30 & echo hi; exit 0", 8000);
  assert.equal(r.exit_code, 0);
  assert.equal(r.timed_out, false);
  assert.equal(r.output, "hi\n");
  assert.ok(ms < 4000, `answered after ${ms.toFixed(0)} ms`);
});

test("a process that leaves the command's process group does not hold the answer past the time limit", async () => {
  const { session, root } = executor();
  // The grandchild starts its own session, so killing the command's group misses it, and it keeps the output pipes open.
  const spawnDetached = `node -e "const c = require('child_process').spawn('sleep', ['20'], { detached: true, stdio: 'inherit' }); require('fs').writeFileSync('pid', String(c.pid)); c.unref()"`;
  try {
    const exited = await timed(session, `${spawnDetached}; echo done`, 8000);
    assert.equal(exited.r.exit_code, 0);
    assert.equal(exited.r.timed_out, false);
    assert.equal(exited.r.output, "done\n");
    assert.ok(exited.ms < 4000, `answered after ${exited.ms.toFixed(0)} ms`);
    try { process.kill(Number(fs.readFileSync(path.join(root, "pid"), "utf8")), "SIGKILL"); } catch { /* gone */ }

    const slow = await timed(session, `${spawnDetached}; sleep 30`, 2000);
    assert.equal(slow.r.timed_out, true);
    assert.ok(slow.ms < 5000, `answered after ${slow.ms.toFixed(0)} ms`);
  } finally {
    try { process.kill(Number(fs.readFileSync(path.join(root, "pid"), "utf8")), "SIGKILL"); } catch { /* gone */ }
  }
});

test("a command's exit code and output come back, and one that runs too long is killed and reported", async () => {
  const { session } = executor();
  const plain = await timed(session, "echo out; echo err >&2; exit 3", 8000);
  assert.equal(plain.r.exit_code, 3);
  assert.equal(plain.r.timed_out, false);
  assert.equal(plain.r.output, "out\nerr\n");
  const long = await timed(session, "sleep 30", 1000);
  assert.equal(long.r.timed_out, true);
  assert.ok(long.ms < 4000, `answered after ${long.ms.toFixed(0)} ms`);
});

test("read_file gets past a line longer than the read limit", async () => {
  const { session, root } = executor();
  const long = "é".repeat(50_000); // 100 KB, with characters of two bytes so the cut has to respect them
  fs.writeFileSync(path.join(root, "big.json"), `${long}\nsecond\nthird\n`);
  const first = await session.request("read_file", { path: "big.json", start_line: 1 }, 10_000) as Record<string, unknown>;
  assert.equal(first.ok, true);
  const text = String(first.text);
  assert.ok(text.startsWith("éé"));
  assert.ok(!text.includes("\uFFFD"), "the cut falls between characters");
  assert.ok(Buffer.byteLength(text) < 66 * 1024);
  assert.match(text, /line 1 is longer than 64 KB/);
  assert.equal(first.truncated, true);
  assert.equal(first.next_line, 2);
  const rest = await session.request("read_file", { path: "big.json", start_line: Number(first.next_line) }, 10_000) as Record<string, unknown>;
  assert.equal(rest.text, "second\nthird\n");
  assert.equal(rest.truncated, false);
});
