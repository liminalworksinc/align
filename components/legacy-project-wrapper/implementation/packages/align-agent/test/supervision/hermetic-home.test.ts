// The guard every test file is loaded with (test/hermetic.ts): home is a temporary folder, and touching the real
// Align or coding app folders fails the file even when the code under test swallows the error.
//
// Every probe here names a path that does not exist, so a broken guard could read or write nothing real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("../hermetic.ts", import.meta.url));
const realHome = os.userInfo().homedir;
const NOWHERE = "hermetic-probe-no-such-entry";

function run(script: string, env: NodeJS.ProcessEnv = {}): { status: number | null; out: string; err: string } {
  const done = spawnSync(process.execPath, ["--import", guard, "--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, ...env } });
  return { status: done.status, out: done.stdout, err: done.stderr };
}

test("this test file runs with a home of its own", () => {
  assert.notEqual(fs.realpathSync(os.homedir()), fs.realpathSync(realHome));
  assert.match(path.basename(os.homedir()), /^align-test-home-/);
  assert.deepEqual(fs.readdirSync(os.homedir()), []);
});

test("home, and the folders a developer's shell may point at real data, are redirected for the test and what it starts", () => {
  const seen = run(`import os from "node:os"; import { execFileSync } from "node:child_process";
    console.log(JSON.stringify({ home: os.homedir(), child: execFileSync("sh", ["-c", "echo $HOME"], { encoding: "utf8" }).trim(),
      align: process.env.ALIGN_HOME ?? null, codex: process.env.CODEX_HOME ?? null, kept: process.env.ALIGN_KEPT ?? null }));`,
  { ALIGN_HOME: path.join(realHome, ".align"), CODEX_HOME: "~/.codex", ALIGN_KEPT: "/tmp/elsewhere" });
  assert.equal(seen.status, 0, seen.err);
  const got = JSON.parse(seen.out);
  assert.match(path.basename(got.home), /^align-test-home-/);
  assert.equal(got.child, got.home);
  assert.deepEqual([got.align, got.codex, got.kept], [null, null, "/tmp/elsewhere"]);
  assert.equal(fs.existsSync(got.home), false, "the temporary home is removed when the test file ends");
});

test("touching the real folders fails the test file, even when the code swallows the error", () => {
  const at = (folder: string): string => JSON.stringify(path.join(realHome, folder, NOWHERE));
  for (const [label, script] of [
    ["a read", `import fs from "node:fs"; try { fs.readFileSync(${at(".align-local")}); } catch {}`],
    ["a named import", `import { existsSync } from "node:fs"; try { existsSync(${at(".claude")}); } catch {}`],
    ["a promise", `import { readdir } from "node:fs/promises"; await readdir(${at(".gemini")}).catch(() => {});`],
    ["a listing", `import fs from "node:fs"; try { fs.readdirSync(${at(".codex")}); } catch {}`],
    ["a write", `import fs from "node:fs"; try { fs.mkdirSync(${at(".align")}); } catch {}`],
  ] as const) {
    const done = run(script);
    assert.equal(done.status, 1, `${label} must fail the file: ${done.err}`);
    assert.match(done.err, /This test file touched the real home directory, which tests must never do:\n {2}\w+ \//, label);
  }
  assert.equal(fs.existsSync(path.join(os.homedir(), ".align", NOWHERE)), false, "and nothing was created");
});

test("other folders under the real home, such as the checkout itself, are left alone, and a named file can be allowed", () => {
  const ok = run(`import fs from "node:fs"; fs.readFileSync(${JSON.stringify(guard)}); fs.existsSync(${JSON.stringify(path.join(realHome, NOWHERE))});`);
  assert.equal(ok.status, 0, ok.err);
  const key = path.join(realHome, ".align-v3-dev", NOWHERE);
  const allowed = run(`import fs from "node:fs"; fs.existsSync(${JSON.stringify(key)});`, { ALIGN_V3_TEST_KEY_FILE: key });
  assert.equal(allowed.status, 0, allowed.err);
  const refused = run(`import fs from "node:fs"; try { fs.existsSync(${JSON.stringify(key)}); } catch {}`, { ALIGN_V3_TEST_KEY_FILE: "" });
  assert.equal(refused.status, 1);
});
