// Every agent action waits for the hook to start, so it loads the command reader (about 500 KB) only for a block rule.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK, makeEnv } from "./helpers.ts";

const t = makeEnv();
after(t.cleanup);
const local = path.join(t.root, "local");
fs.mkdirSync(local, { recursive: true, mode: 0o700 });
t.env.ALIGN_SUPERVISION_HOME = local;

/** The files a built module loads as it starts. */
function loadedAtStart(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const m of fs.readFileSync(file, "utf8").matchAll(/^(?:import|export)\s[^;]*?from\s*"(\.[^"]+)"|^import\s*"(\.[^"]+)"/gm)) loadedAtStart(path.resolve(path.dirname(file), m[1] ?? m[2]), seen);
  return seen;
}

test("the hook starts without the command reader", () => {
  assert.deepEqual([...loadedAtStart(fs.realpathSync(HOOK))].map((f) => path.basename(f)), ["hook.js"], "the entry file loads only Node's own modules before the hook");
  const files = [...loadedAtStart(path.join(path.dirname(fs.realpathSync(HOOK)), "hook-main.js"))].map((f) => f.split(path.sep).join("/"));
  assert.ok(files.some((f) => f.endsWith("/supervision/block-rules.js")), "the walk follows the hook's imports");
  assert.deepEqual(files.filter((f) => f.includes("/supervision/engine/")), []);
});

test("a call is refused when a block rule exists and the command reader cannot be loaded", () => {
  const broken = path.join(t.root, "broken");
  fs.cpSync(path.dirname(fs.realpathSync(HOOK)), path.join(broken, "dist"), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), path.join(broken, "package.json"));
  fs.rmSync(path.join(broken, "dist", "supervision", "call-places.js"));
  const input = JSON.stringify({ session_id: "s", cwd: t.root, tool_name: "Bash", tool_input: { command: "ls" } });
  const call = () => spawnSync(process.execPath, [path.join(broken, "dist", "hook.js"), "claude", "PreToolUse"], { input, env: t.env, encoding: "utf8", timeout: 10_000 });
  assert.equal(call().status, 0);
  assert.doesNotMatch(call().stdout, /deny/);
  fs.writeFileSync(path.join(local, "block-rules.json"), JSON.stringify({ schema: 1, sessions: [], workstreams: [], repos: ["/somewhere/else"] }), { mode: 0o600 });
  assert.match(call().stdout, /"permissionDecision":"deny".*could not check it/);
});
