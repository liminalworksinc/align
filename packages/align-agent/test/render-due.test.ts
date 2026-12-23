// The hooks read a session's files, which are written after its rows are saved. When the process ends in between (a
// crash, a kill, a power cut), the next pass, or the next read of the plan, writes them (hot.ts renderDue).
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, describe, test } from "node:test";
import { tx } from "../src/db.ts";
import { renderHot } from "../src/hot.ts";
import { readPlanNow } from "../src/plan-read.ts";
import { readJson } from "../src/shared/fsx.ts";
import { layout } from "../src/shared/layout.ts";
import type { HotState } from "../src/shared/types.ts";
import { syncOnce } from "../src/sync.ts";
import { ctxFor, makeEnv, runHook, shareSession } from "./helpers.ts";

const cleanups: (() => void)[] = [];
after(() => cleanups.reverse().forEach((c) => c()));

function world() {
  const t = makeEnv();
  cleanups.push(() => t.cleanup());
  const ctx = ctxFor(t);
  cleanups.push(() => ctx.db.close());
  const lid = shareSession(ctx, "claude-code", "sess");
  const due = () => (ctx.db.prepare("SELECT COUNT(*) AS n FROM render_due").get() as { n: number }).n;
  const denied = () => /"deny"/.test(runHook(t, "claude", "PreToolUse", { session_id: "sess", tool_name: "Bash", tool_input: { command: "ls" }, cwd: t.root }).stdout);
  return { t, ctx, lid, due, denied };
}

describe("rows saved by a process that ended before it wrote the files", () => {
  for (const [name, next] of [
    ["the next pass", (ctx: Parameters<typeof syncOnce>[0]) => syncOnce(ctx, { tailBudgetMs: 100 })],
    ["the next read of the plan", (ctx: Parameters<typeof syncOnce>[0]) => readPlanNow(ctx, null)],
  ] as const) {
    test(`a stop holds, and a resume lifts it, from ${name} on`, async () => {
      const { ctx, lid, due, denied } = world();
      assert.equal(due(), 0, "written files are not due");
      const save = (stopped: number) =>
        tx(ctx.db, () =>
          ctx.db.prepare("INSERT INTO latches(local_id, stopped, directive_id, seq, at) VALUES(?,?,'dir',1,?) ON CONFLICT(local_id) DO UPDATE SET stopped=excluded.stopped").run(lid, stopped, new Date().toISOString()));
      save(1);
      assert.equal(denied(), false, "the files are behind");
      await next(ctx);
      assert.equal(denied(), true, "the stop is in force");
      save(0);
      assert.equal(denied(), true);
      await next(ctx);
      assert.equal(denied(), false, "the resume lifted it");
      assert.equal(due(), 0);
    });
  }

  test("a goal hold and a share's new state are written too; counters alone are not", async () => {
    const { t, ctx, lid, due } = world();
    ctx.db.prepare("UPDATE shares SET accepted=accepted+1 WHERE local_id=?").run(lid);
    assert.equal(due(), 0);
    const hold = JSON.stringify({ goal_title: "Ship", by: "Dana", reason: null });
    ctx.db.prepare("INSERT INTO holds(local_id, goal_id, held, json, directive_id, seq, at) VALUES(?,'g_ship',1,?,'dir_hold',1,?)").run(lid, hold, new Date().toISOString());
    ctx.db.prepare("UPDATE shares SET state='suspended' WHERE local_id=?").run(lid);
    assert.equal(due(), 1);
    await syncOnce(ctx, { tailBudgetMs: 100 });
    assert.ok(fs.existsSync(layout.hold(t.home, lid)));
    assert.equal(readJson<HotState>(layout.hot(t.home, lid))?.share?.state, "suspended");
    assert.equal(due(), 0);
  });

  test("each change the hooks read is noted by its own row", () => {
    const { ctx, lid, due } = world();
    const now = new Date().toISOString();
    const hold = JSON.stringify({ goal_title: "Ship", by: "Dana", reason: null });
    for (const [what, sql, ...args] of [
      ["a hold", "INSERT INTO holds(local_id, goal_id, held, json, directive_id, seq, at) VALUES(?,'g_ship',1,?,'d1',1,?)", lid, hold, now],
      ["its release", "UPDATE holds SET held=0, directive_id='d2', seq=2 WHERE local_id=?", lid],
      ["a hold dropped", "DELETE FROM holds WHERE local_id=?", lid],
      ["a new version of the goal", "UPDATE shares SET goal_json=json_set(goal_json, '$.version', 9) WHERE local_id=?", lid],
      ["a move to another goal", "INSERT INTO pending_bindings(local_id, id, goal_id, goal_json, cause, directive_id, origin, created_at) VALUES(?,'pb_1','g_2',NULL,'manual',NULL,NULL,?)", lid, now],
      ["that goal's own new version", "UPDATE pending_bindings SET goal_json='{}' WHERE local_id=?", lid],
      ["the move taken back", "DELETE FROM pending_bindings WHERE local_id=?", lid],
    ]) {
      ctx.db.prepare(sql).run(...args);
      assert.equal(due(), 1, what);
      renderHot(ctx, lid);
      assert.equal(due(), 0, what);
    }
  });

  test("a change that was rolled back leaves nothing due, and writing the files inside a transaction joins it", () => {
    const { ctx, lid, due } = world();
    assert.throws(() => tx(ctx.db, () => {
      ctx.db.prepare("UPDATE shares SET state='stopped' WHERE local_id=?").run(lid);
      throw new Error("undone");
    }), /undone/);
    assert.equal(due(), 0);
    tx(ctx.db, () => {
      ctx.db.prepare("UPDATE shares SET state='suspended' WHERE local_id=?").run(lid);
      renderHot(ctx, lid);
    });
    assert.equal(due(), 0);
  });
});
