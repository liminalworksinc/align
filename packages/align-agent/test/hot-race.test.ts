// Two processes write a session's local files: the command that changes it, and the background sync. Each reads the
// database, then replaces the files, so they take turns: otherwise the slower one puts an older state back.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Ctx } from "../src/context.ts";
import { renderHot } from "../src/hot.ts";
import { readJson, writeJsonAtomic } from "../src/shared/fsx.ts";
import { layout } from "../src/shared/layout.ts";
import type { HotState, SpoolRecord } from "../src/shared/types.ts";
import { ingestSpool } from "../src/sync.ts";
import { ctxFor, makeEnv, PKG, SHARE_GOAL, shareSession } from "./helpers.ts";

test("a session's files are written from the state another process is just saving, not the one before it", async () => {
  const t = makeEnv();
  try {
    const ctx = ctxFor(t);
    const lid = shareSession(ctx, "claude-code", "synthetic-race", undefined, "pending");
    fs.rmSync(layout.hot(t.home, lid), { force: true });

    // Another process, about to write the files.
    const src = (f: string) => JSON.stringify(new URL(`file://${path.join(PKG, "src", f)}`).href);
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { openCtx } = await import(${src("context.ts")});
      const { renderHot } = await import(${src("hot.ts")});
      const ctx = openCtx(process.env, () => undefined);
      process.stdout.write("ready");
      await new Promise((resolve) => process.stdin.once("data", resolve));
      renderHot(ctx, ${JSON.stringify(lid)});
      ctx.db.close();
      process.exit(0);
    `], { env: t.env, stdio: ["pipe", "pipe", "inherit"] });
    const closed = once(child, "close");
    await once(child.stdout, "data");

    // This process is saving the new state: shared, and stopped from the web.
    ctx.db.exec("BEGIN IMMEDIATE");
    ctx.db.prepare("UPDATE shares SET state='shared' WHERE local_id=?").run(lid);
    ctx.db.prepare("INSERT INTO latches(local_id, stopped, directive_id, seq, at) VALUES(?,1,'dir_stop',1,?)").run(lid, new Date().toISOString());
    child.stdin.write("go");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(layout.hot(t.home, lid)), false, "it waits for the state being saved");
    ctx.db.exec("COMMIT");
    assert.deepEqual(await closed, [0, null]);
    assert.equal(readJson<HotState>(layout.hot(t.home, lid))?.share?.state, "shared");
    assert.equal(readJson<{ stopped: boolean }>(layout.latch(t.home, lid))?.stopped, true, "the stop is in force");

    // Inside a transaction of its own process it joins that one.
    ctx.db.exec("BEGIN IMMEDIATE");
    assert.equal(renderHot(ctx, lid)?.share?.state, "shared");
    ctx.db.exec("COMMIT");
    ctx.db.close();
  } finally {
    t.cleanup();
  }
});

for (const switching of [false, true]) {
  test(`a session that opens ${switching ? "the goal it switches to" : "its goal"} keeps a newer version that another process stored at that moment`, () => {
    const t = makeEnv();
    try {
      const other = ctxFor(t);
      const lid = shareSession(other, "claude-code", "synthetic-epoch");
      const goal = switching ? { ...SHARE_GOAL, id: "g_next" } : SHARE_GOAL;
      if (switching) {
        other.db.prepare("INSERT INTO pending_bindings(local_id, id, goal_id, goal_json, cause, created_at) VALUES(?,'pb_1',?,?,'person',?)").run(lid, goal.id, JSON.stringify(goal), new Date().toISOString());
      }
      let version = goal.version;
      const store = () => {
        if (other.db.prepare("SELECT 1 FROM epochs WHERE epoch_id='ep_2'").get()) return;
        const json = JSON.stringify({ ...goal, version: ++version });
        if (switching) other.db.prepare("UPDATE pending_bindings SET goal_json=? WHERE local_id=?").run(json, lid);
        other.db.prepare("UPDATE shares SET goal_json=? WHERE local_id=? AND binding_goal=?").run(json, lid, goal.id);
      };
      // Each time this process is about to write, until it has opened the goal, the other one has just stored the next version.
      const real = ctxFor(t);
      const db = new Proxy(real.db, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (key === "exec") return (sql: string) => (sql === "BEGIN IMMEDIATE" && store(), target.exec(sql));
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const at = new Date().toISOString();
      const record: SpoolRecord = { type: "epoch_open", harness: "claude-code", native_id: "synthetic-epoch", local_id: lid, epoch_id: "ep_2", goal_id: goal.id, starts_at: at, root_turn: "p1", cause: "person", pending_id: "pb_1", directive_id: null, ts: at };
      writeJsonAtomic(path.join(layout.spool(t.home), "0001.json"), record);
      assert.equal(ingestSpool({ ...real, db } as Ctx), 1);
      const row = other.db.prepare("SELECT binding_epoch, goal_json FROM shares WHERE local_id=?").get(lid) as { binding_epoch: string; goal_json: string };
      assert.equal(row.binding_epoch, "ep_2");
      assert.ok(version > goal.version);
      assert.equal(JSON.parse(row.goal_json).version, version);
      other.db.close();
      real.db.close();
    } finally {
      t.cleanup();
    }
  });
}
