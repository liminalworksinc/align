// A full disk: nothing a pass reads can be saved, so a hold would not arrive and nobody would know. The person is told
// at the prompt, at the start of a session, and by the command.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ctxFor, makeEnv, runCli, runHook, shareSession } from "./helpers.ts";

const t = makeEnv();
after(() => t.cleanup());
const preload = (code: string) => ["--import", `data:text/javascript,${encodeURIComponent(`import fs from "node:fs"; ${code}`)}`];
const FULL = 'fs.statfsSync = () => ({ bavail: 300, bsize: 4096 });';
const NO_WRITES = 'const full = () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); }; fs.writeFileSync = full; const open = fs.openSync; fs.openSync = (p, flags, ...rest) => (/^[wa]/.test(String(flags)) ? full() : open(p, flags, ...rest));';
const NOTE = "Align: this computer's disk is full, so a stop, a hold or a new plan may not reach this session. Free some disk space.";
const told = (sid: string, event: string, code: string) => {
  const r = runHook(t, "claude", event, { session_id: sid, source: "startup", prompt_id: `p-${Math.random()}`, prompt: "go on", cwd: t.root }, {}, preload(code));
  return (r.stdout ? (JSON.parse(r.stdout).systemMessage ?? "") : "") as string;
};

test("a shared session's prompt and start say that the disk is full, also when nothing at all can be written", () => {
  const ctx = ctxFor(t);
  shareSession(ctx, "claude-code", "shared-1");
  ctx.db.close();
  for (const event of ["UserPromptSubmit", "SessionStart"]) {
    assert.ok(told("shared-1", event, FULL).includes(NOTE), event);
    assert.ok(told("shared-1", event, FULL + NO_WRITES).includes(NOTE), `${event}, no writes`);
    assert.ok(!told("shared-1", event, "").includes(NOTE), `${event}, room left`);
    // A private session has nothing to wait for.
    assert.ok(!told("private-1", event, FULL).includes(NOTE), `${event}, private`);
  }
});

test("a command that failed on a full disk says so and exits 1", async () => {
  const env = { NODE_OPTIONS: preload(`${FULL} import { DatabaseSync } from "node:sqlite"; DatabaseSync.prototype.prepare = () => { throw new Error("disk I/O error"); };`).join("=") };
  const r = await runCli(t, ["sync"], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^align: this computer's disk is full, so Align could not finish \(disk I\/O error\)\. Free some disk space, then run this again\.$/m);
});
