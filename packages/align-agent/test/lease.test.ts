// The sync lock: taken over when its owner stopped refreshing it, whatever its process id says, without two passes
// going on at once (specs/align/local-agent.md "One-pass sync").
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stillBound } from "../src/api.ts";
import { takeLease } from "../src/lease.ts";
import { ctxFor, makeEnv, PKG, runCli, type TestEnv } from "./helpers.ts";

const lockOf = (t: TestEnv) => path.join(t.home, "sync.lock");
const backdate = (file: string, minutes: number) => {
  const at = new Date(Date.now() - minutes * 60_000);
  fs.utimesSync(file, at, at);
};

/** Another `align sync`: takes the lock, then says once a second whether it may go on. */
async function otherPass(t: TestEnv): Promise<{ child: ChildProcess; lines: string[] }> {
  const src = (f: string) => JSON.stringify(pathToFileURL(path.join(PKG, "src", f)).href);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { openCtx } = await import(${src("context.ts")});
    const { takeLease } = await import(${src("lease.ts")});
    const { stillBound } = await import(${src("api.ts")});
    const ctx = openCtx(process.env, () => undefined);
    console.log(takeLease(ctx, "sync") ? "held" : "busy");
    setInterval(() => console.log(stillBound(ctx) ? "goes on" : "stops"), 200);
  `], { env: t.env, stdio: ["ignore", "pipe", "inherit"] });
  const lines: string[] = [];
  child.stdout!.on("data", (d) => lines.push(...String(d).trim().split("\n")));
  await until(() => lines.includes("goes on"), "the other pass holds the lock");
  assert.equal(lines[0], "held");
  return { child, lines };
}

async function until(ok: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a lock not refreshed for two minutes is taken over although its process id is alive, and its old owner stops", async () => {
  const t = makeEnv();
  const ctx = ctxFor(t);
  const { child, lines } = await otherPass(t);
  try {
    assert.equal(takeLease(ctx, "sync", 500), null, "an owner at work keeps the lock");
    child.kill("SIGSTOP");
    backdate(lockOf(t), 90);
    const release = takeLease(ctx, "sync", 500);
    assert.ok(release, "a suspended owner loses it");
    assert.equal(stillBound(ctx), true);
    const mine = fs.readFileSync(lockOf(t), "utf8");
    const heard = lines.length;
    child.kill("SIGCONT");
    await until(() => lines.length > heard + 2, "the old owner runs again");
    assert.deepEqual([...new Set(lines.slice(heard + 1))], ["stops"], "the old owner refuses to go on");
    assert.equal(fs.readFileSync(lockOf(t), "utf8"), mine, "and leaves the new owner's lock alone");
    release();
    assert.equal(fs.existsSync(lockOf(t)), false);
    assert.equal(stillBound(ctx), true, "releasing the lock ends nothing else");
  } finally {
    child.kill("SIGKILL");
    ctx.db.close();
    t.cleanup();
  }
});

test("after the computer slept, a pass that was running keeps its lock", async () => {
  const t = makeEnv();
  const ctx = ctxFor(t);
  const { child, lines } = await otherPass(t);
  try {
    // What waking looks like: the file is hours old and its owner is about to refresh it.
    backdate(lockOf(t), 300);
    assert.equal(takeLease(ctx, "sync", 8000), null);
    assert.equal(lines.includes("stops"), false);
  } finally {
    child.kill("SIGKILL");
    ctx.db.close();
    t.cleanup();
  }
});

test("doctor names a lock nothing refreshes, and says nothing about a fresh one", async () => {
  const t = makeEnv();
  try {
    ctxFor(t).db.close();
    const locks = async () => {
      const r = await runCli(t, ["doctor", "--json"]);
      return (JSON.parse(r.stdout).checks as { name: string; level: string; detail: string }[]).filter((c) => c.name === "sync lock");
    };
    fs.writeFileSync(lockOf(t), `${process.pid} other`);
    assert.deepEqual(await locks(), []);
    backdate(lockOf(t), 90);
    const [found] = await locks();
    assert.equal(found?.level, "WARN");
    assert.match(found.detail, new RegExp(`process ${process.pid} \\(still running\\).*90 min ago`));
  } finally {
    t.cleanup();
  }
});
