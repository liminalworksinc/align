// The exec port (platform/exec.ts): argument vector only, no shell, time and output limits, a promise that never
// rejects, and the same result shape as fakeExec. Every child here is Node itself (process.execPath), never an outside
// CLI, started with an env built by mcChildEnv. All repos, folders, people and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "./helpers.ts";
import { fakeExec, type ExecOpts as FixtureExecOpts, type ExecResult as FixtureExecResult } from "./mc-support/fixtures.ts";
import {
  realExec, type ExecFileError, type ExecFileFn, type ExecFileOptions, type ExecOpts, type ExecPort, type ExecResult,
} from "../../src/supervision/platform/exec.ts";

const NODE = process.execPath;
const KEYS = ["code", "overflow", "stderr", "stdout", "timedOut"];

// Type-level only: the port's types are the ones the PR 1 fixtures and the PR 5 ports were written against. These lines
// fail only when this file is type-checked, and no gate does that today (`npm run typecheck` covers src/, and node
// strips types when the tests run). The key test below ("same keys") is the run-time part. Noted for the PR 4 build.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameResult: Same<ExecResult, FixtureExecResult> = true;
const sameOpts: Same<ExecOpts, FixtureExecOpts> = true;
const fakeIsAPort: ExecPort = fakeExec();
void [sameResult, sameOpts, fakeIsAPort];

const opts = (over: Partial<ExecOpts> = {}): ExecOpts => ({ timeoutMs: 30_000, maxBuffer: 1 << 20, env: mcChildEnv(), ...over });
const exec = realExec(mcChildEnv());

test("exit 0 resolves with code 0 and both streams captured", async () => {
  const r = await exec(NODE, ["-e", "process.stdout.write('out-synthetic'); process.stderr.write('err-synthetic')"], opts());
  assert.deepEqual(r, { code: 0, stdout: "out-synthetic", stderr: "err-synthetic", timedOut: false, overflow: false });
});

test("a non-zero exit resolves with that code and does not throw", async () => {
  const r = await exec(NODE, ["-e", "process.stderr.write('synthetic failure'); process.exit(3)"], opts());
  assert.equal(r.code, 3);
  assert.equal(r.stderr, "synthetic failure");
  assert.equal(r.timedOut, false);
  assert.equal(r.overflow, false);
});

test("shell text in an argument reaches the program as one literal argument (no shell)", async () => {
  const args = ["; echo hacked", "$(whoami)", "|", "a b  c", "`id`", "&& rm -rf /synthetic/nowhere", "*"];
  const r = await exec(NODE, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args], opts());
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), args);
  assert.doesNotMatch(r.stdout + r.stderr, /^hacked$/m);
});

test("opts.cwd is the program's working folder", async () => {
  const dir = tmpDir("align-mc-exec-cwd-");
  const r = await exec(NODE, ["-e", "process.stdout.write(process.cwd())"], opts({ cwd: dir }));
  assert.equal(r.code, 0);
  assert.equal(fs.realpathSync(r.stdout), fs.realpathSync(dir));
});

test("a program that never exits is stopped at timeoutMs: timedOut true, code null", async () => {
  const r = await exec(NODE, ["-e", "setInterval(() => {}, 1000)"], opts({ timeoutMs: 200 }));
  assert.equal(r.timedOut, true);
  assert.equal(r.code, null);
  assert.equal(r.overflow, false);
});

test("output above maxBuffer: overflow true, the program is stopped, at most maxBuffer characters kept", async () => {
  const r = await exec(NODE, ["-e", "process.stdout.write('s'.repeat(65536)); setInterval(() => {}, 1000)"], opts({ maxBuffer: 1024 }));
  assert.equal(r.overflow, true);
  assert.equal(r.timedOut, false);
  assert.equal(r.code, null);
  assert.ok(r.stdout.length <= 1024, `kept ${r.stdout.length} characters`);
});

test("a missing program gives code 127 and an ENOENT line, without throwing", async () => {
  const missing = path.join(tmpDir("align-mc-exec-missing-"), "no-such-program-synthetic");
  const r = await exec(missing, ["--version"], opts());
  assert.equal(r.code, 127);
  assert.match(r.stderr, /ENOENT/);
  assert.equal(r.stdout, "");
  assert.equal(r.timedOut, false);
  assert.equal(r.overflow, false);
});

test("a working folder that does not exist gives 126 and is not reported as a missing program", async () => {
  const gone = path.join(tmpDir("align-mc-exec-gone-"), "gone");
  const r = await exec(NODE, ["-e", "1"], opts({ cwd: gone }));
  assert.equal(r.code, 126);
  assert.match(r.stderr, /working folder/);
  assert.doesNotMatch(r.stderr, /ENOENT/);
});

test("a file that is not a program gives 126 (cannot start), not 127", { skip: process.platform === "win32" ? "POSIX permission bits" : false }, async () => {
  const file = path.join(tmpDir("align-mc-exec-noexec-"), "not-a-program-synthetic");
  fs.writeFileSync(file, "synthetic text, not a program\n", { mode: 0o600 });
  const r = await exec(file, [], opts());
  assert.equal(r.code, 126);
  assert.match(r.stderr, /EACCES/);
});

test("arguments node rejects and bad limits resolve with 126 instead of rejecting", async () => {
  const nul = await exec(NODE, ["synthetic\0arg"], opts());
  assert.equal(nul.code, 126);
  assert.match(nul.stderr, /could not be started/);
  for (const bad of [{ timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: Number.NaN }, { maxBuffer: 0 }, { maxBuffer: Number.POSITIVE_INFINITY }]) {
    const r = await exec(NODE, ["-e", "1"], opts(bad));
    assert.equal(r.code, 126, JSON.stringify(bad));
    assert.deepEqual(Object.keys(r).sort(), KEYS);
  }
  const noFile = await exec("", [], opts());
  assert.equal(noFile.code, 126);
});

test("opts.env is the whole child env; the port's env is used only when opts.env is empty, never merged", async () => {
  const port = realExec(mcChildEnv({ ...process.env, ALIGN_EXEC_FALLBACK_SYNTHETIC: "fallback" }));
  const show = ["-e", "process.stdout.write(JSON.stringify([process.env.ALIGN_EXEC_FALLBACK_SYNTHETIC ?? null, process.env.ALIGN_EXEC_OPT_SYNTHETIC ?? null]))"];
  const own = await port(NODE, show, opts({ env: mcChildEnv({ PATH: process.env.PATH, ALIGN_EXEC_OPT_SYNTHETIC: "opt" }) }));
  assert.equal(own.code, 0, own.stderr);
  assert.deepEqual(JSON.parse(own.stdout), [null, "opt"]);
  const empty = await port(NODE, show, opts({ env: {} }));
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), ["fallback", null]);
});

test("stdin is closed: a program that reads input ends instead of waiting for the time limit", async () => {
  const r = await exec(NODE, ["-e", "let n = 0; process.stdin.on('data', (d) => (n += d.length)); process.stdin.on('end', () => process.stdout.write('eof ' + n))"], opts({ timeoutMs: 20_000 }));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "eof 0");
  assert.equal(r.timedOut, false);
});

test("fakeExec and realExec give results with the same keys for the same call shape", async () => {
  const fake = fakeExec({ [`${NODE} -e 1`]: { code: 0 } });
  for (const [file, args] of [[NODE, ["-e", "1"]], [NODE, ["-e", "process.exit(2)"]]] as [string, string[]][]) {
    const a = await fake(file, args, opts());
    const b = await exec(file, args, opts());
    assert.deepEqual(Object.keys(a).sort(), KEYS);
    assert.deepEqual(Object.keys(b).sort(), KEYS);
  }
  // An unscripted fake call and a missing program both give 127, so a port maps them the same way.
  const missing = path.join(tmpDir("align-mc-exec-same-"), "absent-synthetic");
  assert.equal((await fakeExec()(missing, [], opts())).code, 127);
  assert.equal((await exec(missing, [], opts())).code, 127);
});

// The calls below never start a program: a fake execFile records the options and replays the error shapes node gives.

function recordingExecFile(reply: (cb: Parameters<ExecFileFn>[3]) => void): ExecFileFn & { calls: { file: string; args: string[]; options: ExecFileOptions }[]; stdinEnded: number } {
  const calls: { file: string; args: string[]; options: ExecFileOptions }[] = [];
  const fn = Object.assign(
    (file: string, args: string[], options: ExecFileOptions, cb: Parameters<ExecFileFn>[3]) => {
      calls.push({ file, args, options });
      queueMicrotask(() => reply(cb));
      return { stdin: { on: () => undefined, end: () => void fn.stdinEnded++ } };
    },
    { calls, stdinEnded: 0 },
  );
  return fn;
}

const err = (fields: { code?: unknown; killed?: boolean; signal?: unknown }): ExecFileError => Object.assign(new Error("synthetic"), fields);

// B9: darwin, linux and win32 pass the same options; windowsHide only has an effect on win32. Only the program differs:
// on win32 a bare name becomes a full path from PATH (tests below).
test("execFile gets argv only, shell false, windowsHide, SIGKILL at the limit, utf8, the caller's env and cwd", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const dir = tmpDir("align-mc-exec-opts-");
  const env = { PATH: "/synthetic/bin", ALIGN_OPTS_SYNTHETIC: "1" };
  const port = realExec({ FALLBACK_SYNTHETIC: "1" }, { execFile: fake, platform: "linux" });
  const args = ["log", "--format=%H", "a b"];
  const r = await port("git", args, { timeoutMs: 30_000.4, maxBuffer: 4096, env, cwd: dir });
  assert.deepEqual(r, { code: 0, stdout: "", stderr: "", timedOut: false, overflow: false });
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0];
  assert.equal(call.file, "git");
  assert.deepEqual(call.args, args);
  assert.notEqual(call.args, args, "the caller's array is copied, not handed over");
  assert.deepEqual(call.options, { env, encoding: "utf8", timeout: 30_001, killSignal: "SIGKILL", maxBuffer: 4096, shell: false, windowsHide: true, cwd: dir });
  assert.equal(fake.stdinEnded, 1, "stdin is closed at once");
});

test("error shapes map to the documented results", async () => {
  const cases: [ExecFileError | null, string, string, ExecResult][] = [
    [null, "out", "err", { code: 0, stdout: "out", stderr: "err", timedOut: false, overflow: false }],
    [err({ code: 2, killed: false, signal: null }), "o", "e", { code: 2, stdout: "o", stderr: "e", timedOut: false, overflow: false }],
    [err({ code: null, killed: true, signal: "SIGKILL" }), "partial", "", { code: null, stdout: "partial", stderr: "", timedOut: true, overflow: false }],
    [err({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), "x".repeat(8), "", { code: null, stdout: "x".repeat(8), stderr: "", timedOut: false, overflow: true }],
    [err({ code: null, killed: false, signal: "SIGTERM" }), "", "", { code: null, stdout: "", stderr: "", timedOut: false, overflow: false }],
  ];
  for (const [e, out, se, want] of cases) {
    const port = realExec({}, { execFile: recordingExecFile((cb) => cb(e, out, se)), platform: "linux" });
    assert.deepEqual(await port("synthetic-tool", [], opts({ env: { PATH: "/synthetic/bin" } })), want, JSON.stringify(e));
  }
  for (const [code, want] of [["ENOENT", 127], ["ENOTDIR", 127], ["EACCES", 126], ["EINVAL", 126]] as [string, number][]) {
    const port = realExec({}, { execFile: recordingExecFile((cb) => cb(err({ code }), "", "")), platform: "linux" });
    const r = await port("synthetic-tool.cmd", [], opts({ env: { PATH: "/synthetic/bin" } }));
    assert.equal(r.code, want, code);
    assert.match(r.stderr, new RegExp(`synthetic-tool\\.cmd: ${code} `));
    assert.equal(r.timedOut, false);
    assert.equal(r.overflow, false);
  }
});

test("a throwing execFile and a missing working folder resolve without running anything", async () => {
  const throwing: ExecFileFn = () => {
    throw Object.assign(new Error("synthetic"), { code: "ERR_INVALID_ARG_VALUE" });
  };
  const r = await realExec({}, { execFile: throwing, platform: "linux" })("synthetic-tool", [], opts({ env: { PATH: "/synthetic/bin" } }));
  assert.equal(r.code, 126);
  assert.match(r.stderr, /ERR_INVALID_ARG_VALUE/);
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const port = realExec({}, { execFile: fake, isDirectory: () => false, platform: "linux" });
  const gone = await port("synthetic-tool", [], opts({ env: { PATH: "/synthetic/bin" }, cwd: "C:\\synthetic\\gone" }));
  assert.equal(gone.code, 126);
  assert.equal(fake.calls.length, 0);
});

test("the env fallback with a fake: an empty opts.env takes the port's env object as is", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const portEnv = { PATH: "/synthetic/bin", ALIGN_PORT_SYNTHETIC: "1" };
  const port = realExec(portEnv, { execFile: fake, platform: "linux" });
  await port("synthetic-tool", [], opts({ env: {} }));
  await port("synthetic-tool", [], opts({ env: { ONLY_SYNTHETIC: "1" } }));
  assert.equal(fake.calls[0].options.env, portEnv);
  assert.deepEqual(fake.calls[1].options.env, { ONLY_SYNTHETIC: "1" });
});

// win32: a bare program name is looked up only in absolute PATH folders, never in the working folder.

const REPO_WIN = "C:\\synthetic\\relay-refactor";
const GIT_WIN = "C:\\synthetic\\Git\\cmd\\git.exe";

function winPort(files: string[], fake: ReturnType<typeof recordingExecFile>): { port: ExecPort; looked: string[] } {
  const looked: string[] = [];
  const present = new Set(files);
  const port = realExec({}, {
    execFile: fake, platform: "win32", isDirectory: () => true,
    isFile: (p) => {
      looked.push(p);
      return present.has(p);
    },
  });
  return { port, looked };
}

test("win32: git.exe from an absolute PATH folder is started by full path, never a git.exe planted in the working folder", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const planted = [`${REPO_WIN}\\git.exe`, "relative\\bin\\git.exe", "git.exe", ".\\git.exe"];
  const { port, looked } = winPort([...planted, GIT_WIN], fake);
  const env = { Path: `relative\\bin;;.;"C:\\synthetic\\Quoted Dir";C:\\synthetic\\Git\\cmd;C:\\synthetic\\Later` };
  const r = await port("git", ["worktree", "prune"], opts({ env, cwd: REPO_WIN }));
  assert.equal(r.code, 0);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].file, GIT_WIN, "the PATH copy, by full path");
  assert.equal(fake.calls[0].options.cwd, REPO_WIN);
  assert.deepEqual(looked, ["C:\\synthetic\\Quoted Dir\\git.exe", GIT_WIN], "only absolute PATH folders are looked in, in order");
});

test("win32: with git.exe only in the working folder or a relative PATH entry, the result is 127 and nothing starts", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const { port, looked } = winPort([`${REPO_WIN}\\git.exe`, "tools\\git.exe", "git.exe"], fake);
  const r = await port("git", ["status"], opts({ env: { PATH: "tools;.;;C:\\synthetic\\empty" }, cwd: REPO_WIN }));
  assert.equal(r.code, 127);
  assert.match(r.stderr, /exec: git: ENOENT \(program not found\)/);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(looked, ["C:\\synthetic\\empty\\git.exe"]);
  // No PATH at all: nothing to look in.
  assert.equal((await port("git", [], opts({ env: { SYSTEMROOT: "C:\\synthetic" } }))).code, 127);
});

test("win32: with both Path and PATH set, git.exe is looked up in the one Node passes to the child (the first in sorted order)", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const sys = "C:\\synthetic\\sys\\git.exe";
  const tools = "C:\\synthetic\\tools\\git.exe";
  const { port, looked } = winPort([sys, tools], fake);
  // Node sorts the keys ("PATH" < "Path" < "path") and keeps the first; insertion order does not matter.
  for (const env of [
    { Path: "C:\\synthetic\\sys", PATH: "C:\\synthetic\\tools;C:\\synthetic\\sys" },
    { PATH: "C:\\synthetic\\tools;C:\\synthetic\\sys", Path: "C:\\synthetic\\sys" },
    { path: "C:\\synthetic\\sys", Path: "C:\\synthetic\\tools" },
  ]) {
    looked.length = 0;
    fake.calls.length = 0;
    const r = await port("git", ["status"], opts({ env, cwd: REPO_WIN }));
    assert.equal(r.code, 0, JSON.stringify(env));
    assert.equal(fake.calls[0].file, tools, JSON.stringify(env));
    assert.equal(looked[0], tools);
  }
  // The first spelling is undefined: Node passes no PATH at all, so nothing is found.
  looked.length = 0;
  const none = await port("git", [], opts({ env: { PATH: undefined, Path: "C:\\synthetic\\sys" } as NodeJS.ProcessEnv, cwd: REPO_WIN }));
  assert.equal(none.code, 127);
  assert.deepEqual(looked, []);
});

test("win32: a full path is used as given, a name ending in .exe is looked up as is, and a .cmd or .bat script is refused", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const { port } = winPort(["C:\\synthetic\\bin\\gh.exe"], fake);
  const env = { PATH: "C:\\synthetic\\bin" };
  assert.equal((await port("D:\\tools\\git.exe", [], opts({ env }))).code, 0);
  assert.equal((await port("gh.exe", [], opts({ env }))).code, 0);
  assert.deepEqual(fake.calls.map((c) => c.file), ["D:\\tools\\git.exe", "C:\\synthetic\\bin\\gh.exe"]);
  for (const script of ["gcloud.cmd", "tool.BAT"]) {
    const r = await port(script, [], opts({ env }));
    assert.equal(r.code, 126, script);
    assert.match(r.stderr, /command script, which Align does not start on Windows/);
  }
  assert.equal(fake.calls.length, 2);
});

test("darwin and linux pass a bare name to execFile unchanged and never look in PATH themselves", async () => {
  for (const platform of ["darwin", "linux"] as const) {
    const fake = recordingExecFile((cb) => cb(null, "", ""));
    let looked = 0;
    const port = realExec({}, { execFile: fake, platform, isFile: () => (looked++, true) });
    await port("git", ["status"], opts({ env: { PATH: "/synthetic/bin" } }));
    assert.equal(fake.calls[0].file, "git", platform);
    assert.equal(looked, 0, platform);
  }
});

test("a time limit above what a timer can hold is clamped to 2^31 - 1 ms, not turned into an instant stop", async () => {
  const fake = recordingExecFile((cb) => cb(null, "", ""));
  const port = realExec({}, { execFile: fake, platform: "linux" });
  await port("synthetic-tool", [], opts({ env: { PATH: "/synthetic/bin" }, timeoutMs: 3e9 }));
  await port("synthetic-tool", [], opts({ env: { PATH: "/synthetic/bin" }, timeoutMs: 2 ** 31 - 1 }));
  assert.deepEqual(fake.calls.map((c) => c.options.timeout), [2 ** 31 - 1, 2 ** 31 - 1]);
});
