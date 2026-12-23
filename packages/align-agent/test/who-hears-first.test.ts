// When a session hears of a hold: which hooks start a sync and how often (hooks/autostart.ts), and in which order the
// sessions of a goal are written (directives.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { handleDirective } from "../src/directives.ts";
import { kickSync } from "../src/hooks/autostart.ts";
import { layout } from "../src/shared/layout.ts";
import type { Directive } from "../src/shared/types.ts";
import { ctxFor, makeEnv, shareSession, SHARE_GOAL, waitFor } from "./helpers.ts";

const cleanups: (() => void)[] = [];
after(() => cleanups.reverse().forEach((c) => c()));

/** A home whose `cli.js` only notes what it was started with. */
function world() {
  const t = makeEnv();
  cleanups.push(() => t.cleanup());
  const bin = path.join(t.root, "bin");
  const log = path.join(t.root, "started.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(layout.logs(t.home), { recursive: true });
  fs.writeFileSync(path.join(bin, "cli.js"), `require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");`);
  const { ALIGN_NO_AUTOSTART: _, ...env } = t.env;
  const started = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  const last = (secondsAgo: number) => {
    for (const f of [layout.lastSync(t.home), layout.spawnLock(t.home)]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "{}");
      const at = new Date(Date.now() - secondsAgo * 1000);
      fs.utimesSync(f, at, at);
    }
  };
  const kick = async (cause: Parameters<typeof kickSync>[3]) => {
    const before = started().length;
    const lock = fs.existsSync(layout.spawnLock(t.home)) ? fs.statSync(layout.spawnLock(t.home)).mtimeMs : 0;
    await kickSync(t.home, path.join(bin, "hook.js"), env, cause);
    if (fs.existsSync(layout.spawnLock(t.home)) && fs.statSync(layout.spawnLock(t.home)).mtimeMs !== lock) await waitFor(() => started().length > before, 10_000, "the sync it started");
    return started().slice(before);
  };
  return { t, last, kick };
}

describe("which hooks start a sync", () => {
  test("by what the hook is for, whatever its coding app calls it: a prompt after 10 s, a tool call after 30 s, a turn's end always", async () => {
    const { last, kick } = world();
    last(15);
    assert.deepEqual(await kick("pre_tool"), []);
    assert.deepEqual(await kick("prompt"), ["sync --hook"]);
    last(15);
    assert.deepEqual(await kick("pre_invocation"), ["sync --hook"]);
    last(31);
    assert.deepEqual(await kick("pre_tool"), ["sync --hook"]);
    last(1);
    assert.deepEqual(await kick("prompt"), []);
    assert.deepEqual(await kick("stop"), ["sync --hook --settle 1500"]);
    assert.deepEqual(await kick("command"), ["sync --hook --settle 0"]);
  });

  test("files dated ahead, from before the clock was set back, hold nothing up", async () => {
    const { last, kick } = world();
    last(-86_400);
    assert.deepEqual(await kick("pre_tool"), ["sync --hook"]);
    last(-1);
    assert.deepEqual(await kick("prompt"), [], "a second ahead is only a clock's grain");
  });
});

describe("a goal many sessions work toward", () => {
  test("a hold is written first for the session that worked last", () => {
    const { t } = world();
    const ctx = ctxFor(t);
    cleanups.push(() => ctx.db.close());
    const ids = ["old", "now", "earlier"].map((sid) => ({ sid, lid: shareSession(ctx, "claude-code", sid) }));
    const at: Record<string, string> = { old: "2026-09-01T10:00:00.000Z", now: "2026-12-22T10:00:00.000Z", earlier: "2026-12-20T10:00:00.000Z" };
    for (const { sid, lid } of ids) ctx.db.prepare("UPDATE sessions SET last_active=? WHERE local_id=?").run(at[sid], lid);
    const now = new Date().toISOString();
    const hold = { goal: { id: SHARE_GOAL.id, title: SHARE_GOAL.title, version: SHARE_GOAL.version }, held_by: { id: "u_dana", name: "Dana Lee" }, reason: null, at: now };
    const r = handleDirective(ctx, { id: "dir_1", seq: 1, ws: "ws_1", kind: "hold", session_keys: ids.map(({ sid }) => `key-${sid}`), goal: null, binding: null, hold, created_at: now } as Directive);
    assert.equal(r.sessions.length, 3);
    const written = ids.map(({ sid, lid }) => ({ sid, at: fs.statSync(layout.hold(t.home, lid), { bigint: true }).mtimeNs })).sort((a, b) => (a.at < b.at ? -1 : 1));
    assert.deepEqual(written.map((w) => w.sid), ["now", "earlier", "old"]);
  });
});
