// The Mission Control test guard itself (D39): every mc test loads it, children inherit it, real hosts are refused,
// local sockets still work, the outside-program shims stop the real gh, claude and the rest that are found on PATH,
// and the two programs the product starts by a fixed path (the macOS notifier, Windows PowerShell) are refused.
// All repos, missions, people, hosts and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import {
  EGRESS_FILE, SHIM_EXIT_CODE, SHIM_MARKER_ENV, SHIM_NAMES, SHIMS_DIR, assertNoShimRun, mcChildEnv, shimMarkerFile, shimRuns,
  withEgressOption, withShimsPath,
} from "./mc-support/no-network.ts";
import { PROGRAM_GUARD_CODE, fixedPathProgram, isLocalHost, isLocalPath, isLocalUrl } from "./mc-support/no-egress.mjs";
import { MC_T0, fakeApprovalPort, fakeClock, fakeExec, fakeVerifier } from "./mc-support/fixtures.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { workerRunner } from "../../src/supervision/engine/audit-scan.ts";

const SUPERVISION = path.dirname(fileURLToPath(import.meta.url));
const TEST_ROOT = path.dirname(SUPERVISION);
const BLOCK_NET = path.join(TEST_ROOT, "fixtures", "block-net.mjs");
const posixOnly = { skip: process.platform === "win32" ? "the shims and Unix sockets are POSIX only (no Windows runner)" : false };

/** The perf folder: the mc benchmarks there run apart (npm run test:supervision:perf) and follow the same rules. */
const PERF = path.join(SUPERVISION, "perf");

function mcTestFiles(): string[] {
  const pick = (dir: string) => fs.readdirSync(dir).filter((f) => /^mc-.*\.test\.ts$/.test(f)).map((f) => path.join(dir, f));
  return [...pick(SUPERVISION), ...pick(TEST_ROOT), ...pick(PERF)];
}

/** The first import statement of a file (side-effect or binding form). */
function firstImport(src: string): string | null {
  // The binding part of an import holds no quotes or semicolons, so the match cannot run on into a later statement.
  const m = /^\s*import\s+(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/m.exec(src);
  return m ? m[1] : null;
}

test("every mc test file loads the guard first, and every one that starts a program passes its env through mcChildEnv", () => {
  const files = mcTestFiles();
  assert.ok(files.some((f) => f.endsWith("mc-test-guard.test.ts")), "this file is found by the scan");
  assert.ok(files.length >= 3);
  assert.ok(files.some((f) => path.dirname(f) === PERF), "the mc benchmarks in perf/ are scanned too");
  for (const file of files) {
    const rel = path.relative(TEST_ROOT, file);
    const src = fs.readFileSync(file, "utf8");
    const first = firstImport(src);
    assert.ok(first && /(^|\/)mc-support\/no-network\.ts$/.test(first), `${rel}: the first import must be mc-support/no-network.ts (found ${first})`);
    const header = /^(?:\/\/.*\n)+/.exec(src)?.[0] ?? "";
    assert.match(header, /synthetic/i, `${rel}: the file must start with a comment saying its data is synthetic`);
    const startsPrograms = /from\s+["'](node:)?child_process["']|require\(\s*["'](node:)?child_process["']\s*\)|\brunCli(AsPerson)?\s*\(/.test(src);
    if (startsPrograms) assert.match(src, /\bmcChildEnv\s*\(/, `${rel}: starts programs, so it must pass their env through mcChildEnv`);
  }
});

test("in this process fetch and WebSocket throw, net refuses a real host, and DNS queries and UDP to a real host throw", () => {
  assert.throws(() => fetch("https://example.test/"), { code: "ERR_ALIGN_TEST_NETWORK" });
  assert.throws(() => new WebSocket("wss://example.test/"), { code: "ERR_ALIGN_TEST_NETWORK" });
  assert.throws(() => net.connect(443, "example.test"), { code: "ERR_ALIGN_TEST_NETWORK" });
  assert.throws(() => http.get("http://example.test/"), { code: "ERR_ALIGN_TEST_NETWORK" });
  assert.throws(() => dns.resolve4("example.test", () => {}), { code: "ERR_ALIGN_TEST_NETWORK" });
  const udp = dgram.createSocket("udp4");
  try {
    assert.throws(() => udp.send(Buffer.from("x"), 53, "192.0.2.1"), { code: "ERR_ALIGN_TEST_NETWORK" });
  } finally {
    udp.close();
  }
  assert.ok(process.env.NODE_OPTIONS?.includes(EGRESS_FILE));
  assert.equal(process.env.PATH?.split(path.delimiter)[0], SHIMS_DIR);
  assert.equal(process.env[SHIM_MARKER_ENV], shimMarkerFile());
});

test("the destination check allows only this machine", () => {
  for (const h of ["localhost", "LOCALHOST", "127.0.0.1", "::1", "[::1]", undefined, ""]) assert.equal(isLocalHost(h), true, String(h));
  for (const h of ["example.test", "0.0.0.0", "127.0.0.2", "::ffff:127.0.0.1", "10.0.0.1"]) assert.equal(isLocalHost(h), false, h);
  assert.equal(isLocalPath("/tmp/align-mc-x/s.sock", "darwin"), true);
  assert.equal(isLocalPath("\\\\.\\pipe\\align-supervise-0123456789abcdef", "win32"), true);
  assert.equal(isLocalPath("\\\\?\\pipe\\align-supervise-0123456789abcdef", "win32"), true);
  assert.equal(isLocalPath("\\\\server.example.test\\pipe\\x", "win32"), false, "a pipe on another computer");
  assert.equal(isLocalPath("//server.example.test/pipe/x", "win32"), false);
  assert.equal(isLocalUrl(new URL("http://127.0.0.1:4100/")), true);
  assert.equal(isLocalUrl(new URL("ws://localhost:4100/")), true);
  assert.equal(isLocalUrl(new URL("data:text/plain,synthetic")), true);
  assert.equal(isLocalUrl(new URL("https://example.test/")), false);
  assert.equal(isLocalUrl(new URL("file:///synthetic/x")), false);
});

test("mcChildEnv keeps the caller's options, adds the guard once, and respects a fake placed before the shims", () => {
  const env = mcChildEnv({ PATH: "/usr/bin", NODE_OPTIONS: "--max-old-space-size=256", HOME: "/synthetic/home" });
  assert.ok(env.NODE_OPTIONS?.startsWith("--max-old-space-size=256 --import "));
  assert.ok(env.NODE_OPTIONS?.includes(EGRESS_FILE));
  assert.equal(withEgressOption(env.NODE_OPTIONS), env.NODE_OPTIONS, "applied twice is applied once");
  assert.equal(env.PATH, [SHIMS_DIR, "/usr/bin"].join(path.delimiter));
  assert.equal(env.HOME, "/synthetic/home");
  assert.equal(env[SHIM_MARKER_ENV], shimMarkerFile());
  const fakeFirst = ["/synthetic/fakes", SHIMS_DIR, "/usr/bin"].join(path.delimiter);
  assert.equal(withShimsPath(fakeFirst), fakeFirst);
  assert.equal(mcChildEnv({ [SHIM_MARKER_ENV]: "/synthetic/marker.log" })[SHIM_MARKER_ENV], "/synthetic/marker.log");
  assert.ok(mcChildEnv({}).PATH?.startsWith(SHIMS_DIR), "an env without PATH still gets the shims");
});

function runNode(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const listen = (server: net.Server, at: string | number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    if (typeof at === "string") server.listen(at, () => resolve());
    else server.listen(at, "127.0.0.1", () => resolve());
  });
const close = (server: net.Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

const CHILD = `
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import dns from "node:dns";
import dgram from "node:dgram";
const attempt = async (fn) => { try { await fn(); return "ok"; } catch (e) { return (e && e.code) || String(e); } };
const connected = (s) => new Promise((resolve, reject) => { s.on("connect", () => { s.destroy(); resolve(); }); s.on("error", reject); });
const out = {
  fetch: await attempt(() => fetch("https://example.test/")),
  websocket: await attempt(() => new WebSocket("wss://example.test/")),
  net: await attempt(() => connected(net.connect(443, "example.test"))),
  tls: await attempt(() => connected(tls.connect(443, "example.test"))),
  http: await attempt(() => new Promise((resolve, reject) => http.get("http://example.test/", resolve).on("error", reject))),
  lookup: await attempt(() => dns.promises.lookup("example.test")),
  resolve4: await attempt(() => new Promise((resolve, reject) => dns.resolve4("example.test", (e) => (e ? reject(e) : resolve())))),
  resolveLocal: await attempt(() => dns.promises.resolve4("localhost")),
  resolverTxt: await attempt(() => new dns.promises.Resolver().resolveTxt("example.test")),
  resolverCallback: await attempt(() => new Promise((resolve, reject) => new dns.Resolver().resolveAny("example.test", (e) => (e ? reject(e) : resolve())))),
  reverse: await attempt(() => dns.promises.reverse("192.0.2.1")),
  lookupService: await attempt(() => dns.promises.lookupService("192.0.2.1", 22)),
  udpSend: await attempt(() => new Promise((resolve, reject) => { const s = dgram.createSocket("udp4"); s.send(Buffer.from("x"), 53, "192.0.2.1", (e) => { s.close(); e ? reject(e) : resolve(); }); })),
  udpRanged: await attempt(() => new Promise((resolve, reject) => { const s = dgram.createSocket("udp4"); s.send(Buffer.from("xy"), 0, 1, 53, "192.0.2.1", (e) => { s.close(); e ? reject(e) : resolve(); }); })),
  udpConnect: await attempt(() => new Promise((resolve, reject) => { const s = dgram.createSocket("udp4"); s.connect(53, "192.0.2.1", (e) => { s.close(); e ? reject(e) : resolve(); }); })),
  udpLocal: await attempt(() => new Promise((resolve, reject) => { const s = dgram.createSocket("udp4"); s.send(Buffer.from("x"), Number(process.env.MC_UDP), "127.0.0.1", (e) => { s.close(); e ? reject(e) : resolve(); }); })),
  unix: await attempt(() => connected(net.connect(process.env.MC_SOCK))),
  loopback: await attempt(() => connected(net.connect(Number(process.env.MC_TCP), "127.0.0.1"))),
  localFetch: await attempt(async () => { const r = await fetch("http://127.0.0.1:" + process.env.MC_HTTP + "/"); if ((await r.text()) !== "ok") throw new Error("body"); }),
};
console.log(JSON.stringify(out));
`;

test("a child started with mcChildEnv cannot reach a real host (TCP, TLS, HTTP, DNS, UDP) but reaches a Unix socket and 127.0.0.1", posixOnly, async () => {
  // Under /tmp so the socket path fits the macOS sun_path limit.
  const dir = fs.mkdtempSync("/tmp/align-mc-");
  const unix = net.createServer((s) => s.end());
  const tcp = net.createServer((s) => s.end());
  const web = http.createServer((_req, res) => res.end("ok"));
  const udp = dgram.createSocket("udp4");
  try {
    await listen(unix, path.join(dir, "s.sock"));
    await listen(tcp, 0);
    await listen(web, 0);
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
    const env = mcChildEnv({
      ...process.env,
      MC_UDP: String(udp.address().port),
      MC_SOCK: path.join(dir, "s.sock"),
      MC_TCP: String((tcp.address() as net.AddressInfo).port),
      MC_HTTP: String((web.address() as net.AddressInfo).port),
    });
    const r = await runNode(["--input-type=module", "-e", CHILD], env);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    for (const k of ["fetch", "websocket", "net", "tls", "http", "lookup", "resolve4", "resolveLocal", "resolverTxt", "resolverCallback", "reverse", "lookupService", "udpSend", "udpRanged", "udpConnect"]) {
      assert.equal(out[k], "ERR_ALIGN_TEST_NETWORK", k);
    }
    assert.equal(out.udpLocal, "ok", "UDP to 127.0.0.1 still works");
    assert.equal(out.unix, "ok");
    assert.equal(out.loopback, "ok");
    assert.equal(out.localFetch, "ok", "a child can still fetch from a local test server");
  } finally {
    udp.close();
    await Promise.all([close(unix), close(tcp), close(web)]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A worker that reports the guard's state inside it (it only reads the functions; nothing is sent anywhere). */
const WORKER_PROBE = `
import { parentPort, Worker } from "node:worker_threads";
import net from "node:net";
import dns from "node:dns";
const state = () => ({
  installed: globalThis[Symbol.for("align.test.noEgress")] === true,
  connect: net.connect.name,
  lookup: dns.lookup.name,
  fetch: globalThis.fetch.name,
});
if (process.env.MC_PROBE_NESTED === "1") {
  // One level down: a worker started by a worker is covered too.
  const inner = new Worker(new URL(import.meta.url), { env: { ...process.env, MC_PROBE_NESTED: "0" } });
  inner.once("message", (m) => parentPort.postMessage({ outer: state(), inner: m }));
} else {
  parentPort.postMessage(state());
}
`;

/** The audit worker's reply protocol, answered only when the guard is in place (engine/audit-scan.ts workerRunner). */
const RUNNER_PROBE = (scanModule: string) => `
import { parentPort } from "node:worker_threads";
import { emptyScanResult } from ${JSON.stringify(scanModule)};
parentPort.on("message", (req) => {
  if (globalThis[Symbol.for("align.test.noEgress")] !== true) {
    parentPort.postMessage({ type: "error", message: "this worker has no network guard" });
    return;
  }
  for (const { index } of req.files) parentPort.postMessage({ type: "file", index, result: emptyScanResult() });
  parentPort.postMessage({ type: "done" });
});
`;

test("worker threads started in this process carry the guard, as the audit's worker runner starts them, and their own workers do too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-worker-"));
  try {
    const probe = path.join(dir, "probe-worker.mjs");
    fs.writeFileSync(probe, WORKER_PROBE);
    const guarded = { installed: true, connect: "guardedConnect", lookup: "guardedLookup", fetch: "guardedFetch" };
    const ask = (env?: NodeJS.ProcessEnv) => new Promise<unknown>((resolve, reject) => {
      // Default options, as workerRunner passes them: no env, no execArgv.
      const w = env ? new Worker(pathToFileURL(probe), { env }) : new Worker(pathToFileURL(probe));
      w.once("message", (m) => {
        resolve(m);
        void w.terminate();
      });
      w.once("error", reject);
    });
    assert.deepEqual(await ask(), guarded, "a worker started with the default env");
    assert.deepEqual(await ask({ ...process.env, MC_PROBE_NESTED: "1" }), { outer: guarded, inner: guarded }, "a worker with its own env, and the worker it starts");

    // The real runner: it rejects when a worker reports no guard.
    const runner = path.join(dir, "runner-worker.mjs");
    fs.writeFileSync(runner, RUNNER_PROBE(pathToFileURL(path.join(TEST_ROOT, "..", "src", "supervision", "engine", "audit-scan.ts")).href));
    const files = [0, 1].map((i) => ({ path: path.join(dir, `synthetic-${i}.jsonl`), parser: "claude" as const, size: 1, mtimeMs: 0, fromOffset: 0, state: null, compressed: false }));
    const result = await workerRunner(2, { url: pathToFileURL(runner) }).run(files, Number.POSITIVE_INFINITY, new Map());
    assert.equal(result.rows.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the guard also loads next to block-net.mjs, which refuses imports of node:net", async () => {
  const r = await runNode(["--import", BLOCK_NET, "--input-type=module", "-e", "console.log('loaded')"], mcChildEnv({ ...process.env }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "loaded");
});

test("each shimmed outside program exits 97 and leaves the marker; gh first", posixOnly, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-shims-"));
  const marker = path.join(dir, "marker.log");
  try {
    const env = mcChildEnv({ ...process.env, [SHIM_MARKER_ENV]: marker });
    const gh = spawnSync("gh", ["pr", "view", "7"], { env, encoding: "utf8" });
    assert.equal(gh.status, SHIM_EXIT_CODE, gh.stderr);
    assert.deepEqual(shimRuns(marker), ["gh pr view 7"]);
    for (const name of SHIM_NAMES) {
      const file = path.join(SHIMS_DIR, name);
      assert.equal(fs.statSync(file).mode & 0o111, 0o111, `${name} is executable`);
      const r = spawnSync(name, ["--synthetic"], { env, encoding: "utf8" });
      assert.equal(r.status, SHIM_EXIT_CODE, name);
    }
    assert.deepEqual(shimRuns(marker), ["gh pr view 7", ...SHIM_NAMES.map((n) => `${n} --synthetic`)]);
    assert.throws(() => assertNoShimRun(marker), /ran an outside program/);
    // This process's own marker is untouched.
    assert.deepEqual(shimRuns(), []);
    assertNoShimRun();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FIXED_PATH_CHILD = `
import childProcess, { execFile, execFileSync, spawn, spawnSync, exec, execSync } from "node:child_process";
import { promisify } from "node:util";
// A script that shows nothing, in case the guard were gone: "return 1" only returns a number.
const OSA = ["/usr/bin/osascript", ["-e", "return 1"]];
const PS = ["C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe", ["-NoProfile", "-Command", "exit 0"]];
const code = async (fn) => { try { await fn(); return "started"; } catch (e) { return (e && e.code) || String(e); } };
const out = {
  execFile: await code(() => execFile(...OSA, () => {})),
  execFileDefault: await code(() => childProcess.execFile(...OSA, () => {})),
  execFilePromise: await code(() => promisify(execFile)(...OSA)),
  execFileSync: await code(() => execFileSync(...OSA)),
  spawn: await code(() => spawn(...OSA)),
  spawnSync: await code(() => spawnSync(...OSA)),
  exec: await code(() => exec("/usr/bin/osascript -e 'return 1'", () => {})),
  execSync: await code(() => execSync("/usr/bin/osascript -e 'return 1'")),
  powershell: await code(() => execFile(...PS, () => {})),
  powershellSpawn: await code(() => spawn(...PS)),
  // Any other program starts as before.
  node: await code(() => execFileSync(process.execPath, ["-e", ""])),
  shell: await code(() => execSync("exit 0")),
};
process.stdout.write(JSON.stringify(out));
`;

test("the macOS notifier and Windows PowerShell, which the product starts by a fixed path no shim can replace, are refused before they start and leave the marker", posixOnly, async () => {
  assert.deepEqual(
    ["/usr/bin/osascript", "osascript", "/opt/synthetic/osascript", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "c:/windows/system32/windowspowershell/v1.0/POWERSHELL.EXE", "powershell", path.join(SHIMS_DIR, "powershell"), "/usr/bin/notify-send"].map(fixedPathProgram),
    ["osascript", null, null, "powershell", "powershell", null, null, null],
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-fixed-"));
  const marker = path.join(dir, "marker.log");
  try {
    const file = path.join(dir, "probe.mjs");
    fs.writeFileSync(file, FIXED_PATH_CHILD);
    const r = await runNode([file], mcChildEnv({ ...process.env, [SHIM_MARKER_ENV]: marker }));
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as Record<string, string>;
    const refused = ["execFile", "execFileDefault", "execFilePromise", "execFileSync", "spawn", "spawnSync", "exec", "execSync", "powershell", "powershellSpawn"];
    assert.deepEqual(Object.fromEntries(refused.map((k) => [k, out[k]])), Object.fromEntries(refused.map((k) => [k, PROGRAM_GUARD_CODE])));
    assert.deepEqual([out.node, out.shell], ["started", "started"]);
    assert.equal(PROGRAM_GUARD_CODE, "ERR_ALIGN_TEST_PROGRAM");
    // Each refusal is in the marker the shims write, so the test file that caused it fails like one that ran a shim.
    const runs = shimRuns(marker);
    assert.equal(runs.length, refused.length);
    assert.deepEqual(runs.slice(0, 6), Array.from({ length: 6 }, () => "osascript -e return 1"));
    assert.ok(runs.slice(6, 8).every((line) => line === "osascript /usr/bin/osascript -e 'return 1'"), runs.join("|"));
    assert.deepEqual(runs.slice(8), ["powershell -NoProfile -Command exit 0", "powershell -NoProfile -Command exit 0"]);
    assert.throws(() => assertNoShimRun(marker), /ran an outside program/);
    assert.deepEqual(shimRuns(), [], "this process's own marker is untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a fake a test puts before the shims runs instead of the shim", posixOnly, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-fake-"));
  const marker = path.join(dir, "marker.log");
  try {
    fs.writeFileSync(path.join(dir, "gh"), "#!/bin/sh\necho synthetic-fake-gh\nexit 0\n", { mode: 0o755 });
    const env = mcChildEnv({ ...process.env, PATH: [dir, process.env.PATH].join(path.delimiter), [SHIM_MARKER_ENV]: marker });
    const r = spawnSync("gh", ["auth", "status"], { env, encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "synthetic-fake-gh");
    assert.deepEqual(shimRuns(marker), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a test file that ran a shim fails when it exits, though every test in it passed, and names the program", posixOnly, async () => {
  // The shims exit 97, which code under test may treat as an ordinary failure and carry on. The exit hook in
  // no-network.ts is what turns a shim run into a failed test file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-exit-"));
  try {
    const write = (name: string, body: string): string => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, [
        `import ${JSON.stringify(pathToFileURL(path.join(SUPERVISION, "mc-support", "no-network.ts")).href)};`,
        `import test from "node:test";`,
        `import { spawnSync } from "node:child_process";`,
        `test("a synthetic test that passes", () => { ${body} });`,
      ].join("\n"));
      return file;
    };
    // The child owns its marker, as a test file run by npm test does: no marker inherited from this process.
    // NODE_TEST_CONTEXT would make the child report to this test runner instead of printing its own results.
    const env = mcChildEnv({ ...process.env });
    delete env[SHIM_MARKER_ENV];
    delete env.NODE_TEST_CONTEXT;
    const hermetic = pathToFileURL(path.join(TEST_ROOT, "hermetic.ts")).href;
    const run = (file: string) => runNode(["--import", hermetic, "--test-reporter=tap", file], env);
    const ran = await run(write("shim-run.test.mjs", `spawnSync("gh", ["--synthetic-exit-check"]);`));
    assert.match(ran.stdout, /^# pass 1$/m, ran.stdout);
    assert.match(ran.stdout, /^# fail 0$/m);
    assert.equal(ran.code, 1, ran.stderr);
    assert.match(ran.stderr, /This test file ran outside programs through the Mission Control test shims, which tests must never do:\n  gh --synthetic-exit-check\n/);
    const quiet = await run(write("no-shim.test.mjs", ""));
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /test shims/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["no-shim.test.mjs", "shim-run.test.mjs"], "the child removed its own marker file");
    assertNoShimRun();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the temporary folders tmpDir, tmpHome and tmpDb make are gone once the test process exits, an open ledger too", async () => {
  // Test ledgers run to hundreds of megabytes; folders left in the temp folder add up run after run.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-sweep-check-"));
  try {
    const child = path.join(dir, "sweep.mjs");
    fs.writeFileSync(child, [
      `import fs from "node:fs";`,
      `import path from "node:path";`,
      `import { tmpDb, tmpDir, tmpHome } from ${JSON.stringify(pathToFileURL(path.join(SUPERVISION, "helpers.ts")).href)};`,
      `const { db, home } = tmpDb();`,
      `db.exec("CREATE TABLE synthetic_rows (n INTEGER)");`,
      `const h = tmpHome();`,
      `fs.writeFileSync(path.join(h, "synthetic.txt"), "synthetic");`,
      `const d = tmpDir("align-mc-sweep-");`,
      `fs.mkdirSync(path.join(d, "a", "b"), { recursive: true });`,
      `console.log(JSON.stringify([path.dirname(home), h, d].map((p) => [p, fs.existsSync(p)])));`,
    ].join("\n"));
    const r = await runNode([child], mcChildEnv({ ...process.env }));
    assert.equal(r.code, 0, r.stderr);
    const made = JSON.parse(r.stdout.trim()) as [string, boolean][];
    assert.equal(made.length, 3);
    for (const [p, existed] of made) {
      assert.ok(existed, `${p} existed while the child ran`);
      assert.ok(path.basename(p).startsWith("align-"), p);
      assert.equal(fs.existsSync(p), false, `${p} was left behind`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the shared fakes: a proof verifies only for its own device and what, exec runs nothing, the clock moves when told", async () => {
  const port = fakeApprovalPort({ now: () => MC_T0 + 5 });
  const req = { kind: "cli_override", what: '{"command":"mission_enable","target":"ms_synthetic","sha256":"00"}', statement: "Turn on mission mode?" } as const;
  const proof = await port.confirm(req);
  assert.ok(!("refused" in proof));
  assert.equal(proof.decided_at, MC_T0 + 5);
  assert.deepEqual(port.requests, [req]);
  const verifier = fakeVerifier();
  assert.equal(verifier.covers(req.what, proof), true);
  assert.equal(verifier.covers('{"command":"lane_drop_force"}', proof), false, "another what");
  assert.equal(verifier.covers(req.what, { ...proof, payload: proof.payload.replace("ms_synthetic", "ms_other") }), false, "a changed payload");
  assert.equal(fakeVerifier({ deviceId: "dev_other" }).covers(req.what, proof), false, "another device");
  assert.equal(fakeVerifier({ deviceId: null }).covers(req.what, proof), false, "no key");
  assert.deepEqual(await fakeApprovalPort({ refuse: "not_enrolled" }).confirm(req), { refused: "not_enrolled" });

  const exec = fakeExec({ "gh pr view 7 --json state": { stdout: '{"state":"OPEN"}' } });
  const opts = { timeoutMs: 1000, maxBuffer: 1 << 20, env: {} };
  assert.deepEqual(await exec("gh", ["pr", "view", "7", "--json", "state"], opts), { code: 0, stdout: '{"state":"OPEN"}', stderr: "", timedOut: false, overflow: false });
  assert.equal((await exec("gcloud", ["compute", "instances", "list"], opts)).code, 127);
  assert.deepEqual(exec.calls.map((c) => c.file), ["gh", "gcloud"]);

  const clock = fakeClock();
  const now = clock.now;
  assert.equal(now(), MC_T0);
  assert.equal(clock.advance(60_000), MC_T0 + 60_000);
  assert.equal(now(), MC_T0 + 60_000);
  clock.set(MC_T0);
  assert.equal(now(), MC_T0);
});
