// The background service per OS (install/service.ts ServicePort, PLAN task 12, pr6.md 8.9): launchd and systemd keep
// their bytes and their launchctl and systemctl argv; win32 gets a Task Scheduler definition (UTF-16LE with a BOM) and
// a generated launcher, registered with schtasks. Every program run goes through a fake run that records argv and
// throws on any argv it was not told to expect, so no real launchctl, systemctl or schtasks runs. Files are written
// only under temporary folders. All users, paths, ports and flags in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LABEL, LAUNCHER_PARENT_WATCH_MS, UNIFIED_LABEL, installService, launchdPlist, serviceFile, serviceHostFile, serviceHostScript, serviceLauncher, serviceLauncherFile,
  servicePortFor, systemdUnit, taskXml, uninstallService, type ServiceSpec,
} from "../../src/supervision/install/service.ts";
import { ipcEndpoint } from "../../src/supervision/platform/ipc.ts";
import type { RunSync } from "../../src/supervision/platform/perms.ts";
import { tmpDir } from "./helpers.ts";

const UNIFIED: ServiceSpec = {
  node: "/opt/synthetic/bin/node", daemon: "/Users/sampleuser/.align-local/unified-runtime/cli.js",
  commandArgs: ["supervise", "up", "--guardrails", "--wake", "--home", "/Users/sampleuser/.align-local"],
  startOnLogin: true,
  wakeEnvironment: { ALIGN_HOME: "/Users/sampleuser/.align", CODEX_HOME: "/Users/sampleuser/.codex-alt" },
  alignHome: "/Users/sampleuser/.align-local", port: 0, home: "/Users/sampleuser", path: "/opt/synthetic/bin:/usr/bin:/bin",
  log: "/Users/sampleuser/.align-local/supervise.log",
};
const LEGACY: ServiceSpec = {
  node: "/opt/synthetic/bin/node", daemon: "/Users/sampleuser/.align/bin/current/daemon.js", alignHome: "/Users/sampleuser/.align", port: 3456,
  home: "/Users/sampleuser", log: "/Users/sampleuser/.align/align-d.log", path: "/usr/bin:/bin",
};
const NO_LOGIN: ServiceSpec = { ...UNIFIED, startOnLogin: false, path: '/a&b/<c>:/d%e"f' };

/**
 * SHA-256 and length of launchdPlist and systemdUnit for the specs above, as the code at the PR 6 base (03a2b324,
 * install/service.ts before ServicePort) renders them. A change to these bytes fails here.
 */
const BASE_BYTES: Record<string, [string, number]> = {
  "unified plist": ["6591f89d8c8db335e3931dc3fce58185439b9b0e37ec1608656dfe861002438e", 1343],
  "unified unit": ["832edcb7bc0a49c48c156c356cb1d49f37fa315791f9f9054fc13cc0721c16cb", 760],
  "legacy plist": ["5b9cf7301b6bb1892df5c5654e6ddbd2a00a74049793250c8e4e58cb318f601a", 973],
  "legacy unit": ["c0e05bea8028a55accfaef5d89aa08cdb14cf840ffd7977c6a198512c2435211", 516],
  "noLogin plist": ["30444a81e64b88f448ce6d3324bd469ace72c6bd2390ed1f05e005dd4dfd477f", 1338],
  "noLogin unit": ["6a36ff3ff0570d0187b17b8122c14ddb3bc67f288da660148322d19d20d1626e", 702],
};

const WIN_HOME = "C:\\Users\\sample user\\R&D <x>\\it's\\.align-local";
const WIN_SPEC: ServiceSpec = {
  node: "C:\\Program Files\\nodejs\\node.exe",
  daemon: `${WIN_HOME}\\unified-runtime\\cli.js`,
  commandArgs: ["supervise", "up", "--steering", "--home", WIN_HOME],
  startOnLogin: true,
  wakeEnvironment: { ALIGN_HOME: "C:\\Users\\sample user\\.align" },
  alignHome: WIN_HOME, port: 0, home: "C:\\Users\\sample user", path: "C:\\Program Files\\nodejs;C:\\Windows\\System32",
  log: `${WIN_HOME}\\supervise.log`,
};
const WIN_ENV = { USERNAME: "sampleuser", USERDOMAIN: "SAMPLEPC", SystemRoot: "C:\\Windows" };

const sha = (t: string | Buffer) => crypto.createHash("sha256").update(t).digest("hex");

/** A run that answers only the argv it is given, in order; anything else throws (so an unexpected program fails the test). */
function scriptedRun(expected: { argv: [string, string[]]; fail?: string }[]): RunSync & { calls: [string, string[]][] } {
  const calls: [string, string[]][] = [];
  const run = ((cmd: string, args: readonly string[]) => {
    calls.push([cmd, [...args]]);
    const next = expected[calls.length - 1];
    if (!next) throw new Error(`unexpected run in a test: ${cmd} ${args.join(" ")}`);
    assert.deepEqual([cmd, [...args]], next.argv, `run ${calls.length}`);
    if (next.fail) throw new Error(next.fail);
    return "";
  }) as RunSync & { calls: [string, string[]][] };
  run.calls = calls;
  return run;
}

test("darwin and linux render the same bytes as the PR 6 base launchdPlist and systemdUnit", () => {
  for (const [name, spec] of [["unified", UNIFIED], ["legacy", LEGACY], ["noLogin", NO_LOGIN]] as const) {
    const plist = servicePortFor("darwin", scriptedRun([])).render(spec) as string;
    const unit = servicePortFor("linux", scriptedRun([])).render(spec) as string;
    assert.equal(plist, launchdPlist(spec));
    assert.equal(unit, systemdUnit(spec));
    assert.deepEqual([sha(plist), plist.length], BASE_BYTES[`${name} plist`], `${name} plist`);
    assert.deepEqual([sha(unit), unit.length], BASE_BYTES[`${name} unit`], `${name} unit`);
  }
});

test("serviceFile keeps the darwin and linux paths; win32 puts the unified task file in the supervision home", () => {
  assert.deepEqual(serviceFile("/Users/sampleuser", "darwin", UNIFIED_LABEL), { kind: "launchd", file: "/Users/sampleuser/Library/LaunchAgents/align-supervise.plist" });
  assert.deepEqual(serviceFile("/home/sampleuser", "linux"), { kind: "systemd", file: "/home/sampleuser/.config/systemd/user/align-d.service" });
  assert.deepEqual(serviceFile("/home/sampleuser", "linux", UNIFIED_LABEL, "/ignored"), { kind: "systemd", file: "/home/sampleuser/.config/systemd/user/align-supervise.service" });
  assert.deepEqual(serviceFile("/x", "win32", UNIFIED_LABEL, "/tmp/align-sup"), { kind: "task_scheduler", file: path.join("/tmp/align-sup", "align-supervise.task.xml") });
  assert.deepEqual(serviceFile("/x", "win32", UNIFIED_LABEL), { kind: "none", file: null }, "no supervision home given");
  assert.deepEqual(serviceFile("/x", "win32", LABEL, "/tmp/align-sup"), { kind: "none", file: null }, "the legacy service has no Windows form");
  assert.deepEqual(serviceFile("/x", "freebsd"), { kind: "none", file: null });
  assert.equal(servicePortFor("freebsd", scriptedRun([])).kind, "none");
});

test("launchd load runs bootout then bootstrap, retrying bootstrap with the base backoff; unload runs bootout", () => {
  const file = "/Users/sampleuser/Library/LaunchAgents/align-supervise.plist";
  const waits: number[] = [];
  const ok = scriptedRun([
    { argv: ["launchctl", ["bootout", "gui/501/align-supervise"]], fail: "not loaded" },
    { argv: ["launchctl", ["bootstrap", "gui/501", file]] },
  ]);
  servicePortFor("darwin", ok, { uid: () => 501, sleep: (ms) => waits.push(ms) }).load(UNIFIED_LABEL, file, UNIFIED);
  assert.equal(ok.calls.length, 2);
  assert.deepEqual(waits, []);

  const flaky = scriptedRun([
    { argv: ["launchctl", ["bootout", "gui/501/align-supervise"]] },
    { argv: ["launchctl", ["bootstrap", "gui/501", file]], fail: "Bootstrap failed: 5: Input/output error" },
    { argv: ["launchctl", ["bootstrap", "gui/501", file]], fail: "Bootstrap failed: 5: Input/output error" },
    { argv: ["launchctl", ["bootstrap", "gui/501", file]] },
  ]);
  servicePortFor("darwin", flaky, { uid: () => 501, sleep: (ms) => waits.push(ms) }).load(UNIFIED_LABEL, file, UNIFIED);
  assert.deepEqual(waits, [250, 500]);

  const never = scriptedRun([
    { argv: ["launchctl", ["bootout", "gui/501/align-supervise"]] },
    ...[0, 1, 2, 3, 4].map(() => ({ argv: ["launchctl", ["bootstrap", "gui/501", file]] as [string, string[]], fail: "Bootstrap failed" })),
  ]);
  waits.length = 0;
  assert.throws(() => servicePortFor("darwin", never, { uid: () => 501, sleep: (ms) => waits.push(ms) }).load(UNIFIED_LABEL, file, UNIFIED), /Bootstrap failed/);
  assert.deepEqual(waits, [250, 500, 1000, 2000]);

  const off = scriptedRun([{ argv: ["launchctl", ["bootout", "gui/501/align-supervise"]] }]);
  servicePortFor("darwin", off, { uid: () => 501 }).unload(UNIFIED_LABEL);
  assert.equal(off.calls.length, 1);
});

test("systemd load runs daemon-reload then enable --now (start when startOnLogin is false); unload runs disable --now", () => {
  const on = scriptedRun([
    { argv: ["systemctl", ["--user", "daemon-reload"]] },
    { argv: ["systemctl", ["--user", "enable", "--now", "align-supervise.service"]] },
  ]);
  servicePortFor("linux", on).load(UNIFIED_LABEL, "/unused", UNIFIED);
  assert.equal(on.calls.length, 2);
  const once = scriptedRun([
    { argv: ["systemctl", ["--user", "daemon-reload"]] },
    { argv: ["systemctl", ["--user", "start", "align-supervise.service"]] },
  ]);
  servicePortFor("linux", once).load(UNIFIED_LABEL, "/unused", NO_LOGIN);
  assert.equal(once.calls.length, 2);
  const off = scriptedRun([{ argv: ["systemctl", ["--user", "disable", "--now", "align-d.service"]] }]);
  servicePortFor("linux", off).unload(LABEL);
  assert.equal(off.calls.length, 1);
});

test("win32 taskXml is UTF-16LE with a BOM and holds the required trigger, principal, settings and one Exec", () => {
  const bytes = taskXml(WIN_SPEC, "SAMPLEPC\\sampleuser", WIN_ENV);
  assert.ok(Buffer.isBuffer(bytes));
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], "UTF-16LE byte order mark");
  const text = bytes.subarray(2).toString("utf16le");
  assert.match(text, /^<\?xml version="1\.0" encoding="UTF-16"\?>\r\n<Task version="1\.2" xmlns="http:\/\/schemas\.microsoft\.com\/windows\/2004\/02\/mit\/task">/);
  for (const piece of [
    "<LogonTrigger>", "<UserId>SAMPLEPC\\sampleuser</UserId>", "<LogonType>InteractiveToken</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>",
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>", "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>", "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<Hidden>true</Hidden>",
    "<RestartOnFailure>\r\n      <Interval>PT1M</Interval>\r\n      <Count>3</Count>\r\n    </RestartOnFailure>",
  ]) {
    assert.ok(text.includes(piece), piece);
  }
  assert.equal(text.match(/<Exec>/g)?.length, 1, "one action");
  const command = /<Command>([^<]*)<\/Command>/.exec(text)![1];
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(text)![1];
  // Hidden does not hide the window of the program a task starts, and node.exe is a console program: the task runs
  // wscript.exe (no window) by its full System32 path, never node directly.
  assert.equal(command, "C:\\Windows\\System32\\wscript.exe");
  assert.doesNotMatch(text, /node\.exe/, "the task never starts node itself, so no console window opens at logon");
  // The arguments: no prompts (//B), no banner, the JScript engine, and the quoted host script path; &, <, > and ' in
  // it are XML-escaped.
  assert.equal(args, "//B //NoLogo //E:JScript &quot;C:\\Users\\sample user\\R&amp;D &lt;x&gt;\\it&apos;s\\.align-local\\unified-runtime\\align-d-host.js&quot;");
  const decoded = args.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  assert.equal(decoded, `//B //NoLogo //E:JScript "${serviceHostFile(WIN_SPEC)}"`);
  // wscript.exe follows SystemRoot, as schtasks and icacls do.
  const other = taskXml(WIN_SPEC, "SAMPLEPC\\sampleuser", { SystemRoot: "D:\\Win" }).subarray(2).toString("utf16le");
  assert.equal(/<Command>([^<]*)<\/Command>/.exec(other)![1], "D:\\Win\\System32\\wscript.exe");
  assert.doesNotMatch(args, /supervise|--home|--steering/, "no flag travels through the task's command line");
  assert.ok(text.includes("<WorkingDirectory>C:\\Users\\sample user\\R&amp;D &lt;x&gt;\\it&apos;s\\.align-local</WorkingDirectory>"));
  const stripped = text.replace(/&(amp|lt|gt|quot|apos);/g, "");
  assert.doesNotMatch(stripped, /&/, "no raw &");
  assert.doesNotMatch(stripped, /<(?![/?A-Za-z])/, "no < that does not open markup");
});

test("win32 taskXml with startOnLogin false has no trigger and no restart; a non-unified spec is refused", () => {
  const text = taskXml({ ...WIN_SPEC, startOnLogin: false }, "SAMPLEPC\\sampleuser").subarray(2).toString("utf16le");
  assert.ok(text.includes("<Triggers />"));
  assert.doesNotMatch(text, /LogonTrigger|RestartOnFailure/);
  assert.throws(() => taskXml(LEGACY, "SAMPLEPC\\sampleuser"), /only the unified supervision command/);
});

test("win32 load runs schtasks /Create /XML then /Run; unload runs /End then /Delete /F (a task not running is fine)", () => {
  const file = `${WIN_HOME}\\align-supervise.task.xml`;
  const load = scriptedRun([
    { argv: ["schtasks", ["/Create", "/TN", "align-supervise", "/XML", file, "/F"]] },
    { argv: ["schtasks", ["/Run", "/TN", "align-supervise"]] },
  ]);
  servicePortFor("win32", load, { env: WIN_ENV }).load(UNIFIED_LABEL, file, WIN_SPEC);
  assert.equal(load.calls.length, 2);
  const unload = scriptedRun([
    { argv: ["schtasks", ["/End", "/TN", "align-supervise"]], fail: "ERROR: The task is not running." },
    { argv: ["schtasks", ["/Delete", "/TN", "align-supervise", "/F"]] },
  ]);
  servicePortFor("win32", unload, { env: WIN_ENV }).unload(UNIFIED_LABEL);
  assert.equal(unload.calls.length, 2);
  const port = servicePortFor("win32", scriptedRun([]), { env: WIN_ENV });
  assert.equal(port.kind, "task_scheduler");
  const rendered = port.render(WIN_SPEC) as Buffer;
  assert.ok(rendered.subarray(2).toString("utf16le").includes("<UserId>SAMPLEPC\\sampleuser</UserId>"), "the task names the installing user");
  assert.throws(() => servicePortFor("win32", scriptedRun([]), { env: { SystemRoot: "C:\\Windows" } }).render(WIN_SPEC), /USERNAME and USERDOMAIN/);
  assert.throws(() => servicePortFor("win32", scriptedRun([]), { env: { ...WIN_ENV, USERNAME: "a\\b" } }).render(WIN_SPEC), /cannot have/);
});

test("win32 default run starts schtasks by its full System32 path with System32 as the working folder", (t) => {
  const seen: { file: string; args: string[]; cwd: unknown }[] = [];
  t.mock.method(childProcess, "execFileSync", ((file: string, args: string[], opts: { cwd?: string }) => {
    seen.push({ file, args: [...args], cwd: opts?.cwd });
    return Buffer.from("");
  }) as never);
  servicePortFor("win32", undefined, { env: WIN_ENV }).load(UNIFIED_LABEL, "C:\\x\\align-supervise.task.xml", WIN_SPEC);
  assert.deepEqual(seen.map((s) => s.file), ["C:\\Windows\\System32\\schtasks.exe", "C:\\Windows\\System32\\schtasks.exe"]);
  assert.deepEqual(seen.map((s) => s.cwd), ["C:\\Windows\\System32", "C:\\Windows\\System32"]);
  assert.deepEqual(seen[0].args, ["/Create", "/TN", "align-supervise", "/XML", "C:\\x\\align-supervise.task.xml", "/F"]);
});

test("the host script starts node on the launcher with its window hidden, waits for it and ends with its exit code", () => {
  const bytes = serviceHostScript(WIN_SPEC);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], "UTF-16LE with a BOM, so a non-ASCII profile folder reads right");
  const text = bytes.subarray(2).toString("utf16le");
  const lines = text.split("\r\n");
  assert.ok(lines.includes('var shell = new ActiveXObject("WScript.Shell");'));
  const run = lines.find((l) => l.startsWith("WScript.Quit(shell.Run("))!;
  // shell.Run(command, 0 = hidden window, true = wait for it); WScript.Quit passes node's exit code to the task.
  const m = /^WScript\.Quit\(shell\.Run\((".*"), 0, true\)\);$/.exec(run);
  assert.ok(m, run);
  assert.equal(JSON.parse(m[1]), `"C:\\Program Files\\nodejs\\node.exe" "${serviceLauncherFile(WIN_SPEC)}"`);
  assert.equal(serviceHostFile(WIN_SPEC), `${WIN_HOME}\\unified-runtime\\align-d-host.js`);
  // Nothing but the two quoted paths: no flag or setting travels through this command line either.
  assert.doesNotMatch(m[1], /supervise|--home|--steering|ALIGN_/);
  // A double quote or a control character cannot be in a Windows path, so one in either path is refused, not written.
  assert.throws(() => serviceHostScript({ ...WIN_SPEC, node: 'C:\\a"b\\node.exe' }), /double quote/);
  assert.throws(() => serviceHostScript({ ...WIN_SPEC, daemon: "C:\\a\nb\\cli.js" }), /double quote/);
  assert.throws(() => serviceHostScript(LEGACY), /only the unified supervision command/);
  // U+2028 ends a line in JScript source; a path holding it stays one string literal.
  const odd = serviceHostScript({ ...WIN_SPEC, node: "C:\\a\u2028b\\node.exe" }).subarray(2).toString("utf16le");
  assert.ok(odd.includes("a\\u2028b"), "escaped");
  assert.equal(odd.includes("\u2028"), false);
});

test("the launcher adds the recorded PATH in front of the PATH the task started with (Windows names it Path), never in its place", async () => {
  // install/unified.ts reads env.PATH from a plain copy of the environment, where Windows keeps the name Path, so the
  // recorded PATH can be the wake folders alone. The launcher must keep the inherited folders (git, gh) after them.
  const dir = tmpDir("align-mc-svc-");
  const runtime = path.join(dir, "unified-runtime");
  fs.mkdirSync(path.join(runtime, "supervision"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(runtime, "supervision", "cli.js"), [
    'import fs from "node:fs";',
    "export async function supervise() {",
    '  fs.writeFileSync(process.env.ALIGN_SUPERVISION_HOME + "/seen.json", JSON.stringify({ path: process.env.PATH }));',
    "  return 0;",
    "}",
  ].join("\n"));
  const spec: ServiceSpec = {
    ...UNIFIED, daemon: path.join(runtime, "cli.js"), alignHome: dir, log: path.join(dir, "supervise.log"), commandArgs: ["supervise", "up", "--home", dir],
    path: "C:\\Users\\sample user\\.local\\bin;C:\\Synthetic\\Git\\cmd",
  };
  fs.writeFileSync(serviceLauncherFile(spec), serviceLauncher(spec));
  const { mcChildEnv } = await import("./mc-support/no-network.ts");
  const env = mcChildEnv();
  // The PATH the task starts with: the person's folders, one of them also in the recorded PATH in other letter case.
  const inherited = `C:\\synthetic\\git\\CMD;C:\\Synthetic\\GitHub CLI;${env.PATH}`;
  const r = childProcess.spawnSync(process.execPath, [serviceLauncherFile(spec)], { env: { ...env, PATH: inherited }, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8")).path.split(";");
  assert.deepEqual(seen.slice(0, 3), ["C:\\Users\\sample user\\.local\\bin", "C:\\Synthetic\\Git\\cmd", "C:\\Synthetic\\GitHub CLI"], "recorded first, inherited kept, each once");
  assert.deepEqual(seen.slice(3), env.PATH!.split(";").filter(Boolean), "the rest of the inherited PATH follows, in order");
  assert.equal(seen.filter((d: string) => d.toLowerCase() === "c:\\synthetic\\git\\cmd").length, 1, "a folder in both appears once, letter case ignored");
});

test("the launcher holds the home, flags and environment as JSON, sets them before loading the runtime, and has no shell syntax", () => {
  const text = serviceLauncher(WIN_SPEC);
  const settingsLine = text.split("\n").find((l) => l.startsWith("const settings = "))!;
  const settings = JSON.parse(settingsLine.slice("const settings = ".length, -1));
  assert.deepEqual(settings.argv, ["up", "--steering", "--home", WIN_HOME], "supervise([\"up\", ...flags, \"--home\", home])");
  assert.deepEqual(settings.env, {
    ALIGN_SUPERVISION_HOME: WIN_HOME, ALIGN_HOME: "C:\\Users\\sample user\\.align", ALIGN_PORT: "0", ALIGN_WAKE: "0",
    HOME: "C:\\Users\\sample user", PATH: "C:\\Program Files\\nodejs;C:\\Windows\\System32",
  });
  assert.equal(settings.log, `${WIN_HOME}\\supervise.log`);
  assert.ok(text.indexOf("process.env[key] = value") < text.indexOf('import("./supervision/cli.js")'), "environment first, runtime after");
  assert.match(text, /process\.exitCode = await supervise\(settings\.argv\);/);
  for (const shellish of ["child_process", "cmd.exe", "cmd /c", "powershell", "$(", "`", "&&", "||", "%", "/bin/sh", "spawn", "exec("]) {
    assert.equal(text.replace(settingsLine, "").includes(shellish), false, `no ${shellish}`);
  }
  assert.equal(serviceLauncherFile(WIN_SPEC), `${WIN_HOME}\\unified-runtime\\align-d-launch.mjs`);
  assert.equal(serviceLauncherFile(UNIFIED), "/Users/sampleuser/.align-local/unified-runtime/align-d-launch.mjs");
});

test("the launcher sets the environment, logs output to the log file and calls supervise with the JSON argv (run with a stand-in runtime)", async () => {
  const dir = tmpDir("align-mc-svc-");
  const runtime = path.join(dir, "unified-runtime");
  fs.mkdirSync(path.join(runtime, "supervision"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module" }));
  // A synthetic stand-in for the installed runtime's supervise(): it records what it was given.
  fs.writeFileSync(path.join(runtime, "supervision", "cli.js"), [
    'import fs from "node:fs";',
    "export async function supervise(argv) {",
    '  process.stdout.write("synthetic listening line\\n");',
    '  fs.writeFileSync(process.env.ALIGN_SUPERVISION_HOME + "/seen.json", JSON.stringify({ argv, wake: process.env.ALIGN_WAKE, path: process.env.PATH }));',
    "  return 0;",
    "}",
  ].join("\n"));
  const spec: ServiceSpec = { ...UNIFIED, daemon: path.join(runtime, "cli.js"), alignHome: dir, log: path.join(dir, "supervise.log"), commandArgs: ["supervise", "up", "--home", dir] };
  const launcher = serviceLauncherFile(spec);
  fs.writeFileSync(launcher, serviceLauncher(spec));
  const { mcChildEnv } = await import("./mc-support/no-network.ts");
  const env = mcChildEnv();
  const r = childProcess.spawnSync(process.execPath, [launcher], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  // PATH: the recorded one first, then the one the launcher started with (Windows separates folders with ";").
  const path_ = [UNIFIED.path, ...env.PATH!.split(";").filter(Boolean)].join(";");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8")), { argv: ["up", "--home", dir], wake: "0", path: path_ });
  assert.equal(fs.readFileSync(path.join(dir, "supervise.log"), "utf8"), "synthetic listening line\n");
  assert.equal(r.stdout, "", "output goes to the log, not the console");
});

test("the launcher closes align-d as on SIGTERM once the program that started it has ended (Task Scheduler's End stops only wscript.exe)", async (t) => {
  const text = serviceLauncher(WIN_SPEC);
  assert.ok(text.includes("const parent = process.ppid;"));
  assert.ok(text.includes("process.kill(parent, 0);"));
  assert.ok(text.includes('process.emit("SIGTERM", "SIGTERM")'));
  assert.ok(text.includes(`}, ${LAUNCHER_PARENT_WATCH_MS});`) && text.includes("watch.unref();"), "checked on a timer that never keeps node running");
  assert.ok(text.indexOf("const watch = setInterval(") < text.indexOf('import("./supervision/cli.js")'), "watching starts before the runtime loads");

  // Run it: a stand-in runtime whose supervise() waits for SIGTERM like `align supervise up`. A short-lived parent
  // (standing in for wscript.exe) starts the launcher and exits at once; the launcher must then close and exit.
  const dir = tmpDir("align-mc-svc-");
  const runtime = path.join(dir, "unified-runtime");
  fs.mkdirSync(path.join(runtime, "supervision"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(runtime, "supervision", "cli.js"), [
    'import fs from "node:fs";',
    "export async function supervise() {",
    '  fs.writeFileSync(process.env.ALIGN_SUPERVISION_HOME + "/started", String(process.pid));',
    "  const keep = setInterval(() => {}, 1000);",
    '  await new Promise((resolve) => process.once("SIGTERM", resolve));',
    "  clearInterval(keep);",
    '  fs.writeFileSync(process.env.ALIGN_SUPERVISION_HOME + "/closed", "closed");',
    "  return 0;",
    "}",
  ].join("\n"));
  const spec: ServiceSpec = { ...UNIFIED, daemon: path.join(runtime, "cli.js"), alignHome: dir, log: path.join(dir, "supervise.log"), commandArgs: ["supervise", "up", "--home", dir] };
  const launcher = serviceLauncherFile(spec);
  fs.writeFileSync(launcher, serviceLauncher(spec));
  const { mcChildEnv } = await import("./mc-support/no-network.ts");
  const env = mcChildEnv();
  // The parent waits until supervise() runs (as wscript.exe waits for node), so the launcher reads its real parent's
  // id; on macOS and Linux an orphan's parent id becomes another process's.
  const started = path.join(dir, "started");
  const host = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    `const c = spawn(process.execPath, [${JSON.stringify(launcher)}], { detached: true, stdio: "ignore", env: process.env });`,
    "c.unref();",
    "const until = Date.now() + 15000;",
    `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(started)}) || Date.now() > until) { clearInterval(wait); process.stdout.write(String(c.pid)); } }, 20);`,
  ].join("\n");
  const r = childProcess.spawnSync(process.execPath, ["-e", host], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  const pid = Number(r.stdout);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, r.stdout);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  t.after(() => {
    if (alive()) process.kill(pid, "SIGKILL");
  });
  const deadline = Date.now() + LAUNCHER_PARENT_WATCH_MS * 5 + 5_000;
  while (alive() && Date.now() < deadline) await new Promise((res) => setTimeout(res, 100));
  assert.equal(alive(), false, "node ended after the program that started it ended");
  assert.equal(fs.readFileSync(started, "utf8"), String(pid));
  assert.equal(fs.readFileSync(path.join(dir, "closed"), "utf8"), "closed", "align-d closed as on SIGTERM, not killed");
  assert.equal(fs.readFileSync(path.join(dir, "supervise.log"), "utf8"), "The program that started align-d has ended, so align-d is stopping.\n");
});

test("installService and uninstallService with a win32 port write the task file and the launcher, register, then remove", () => {
  const home = tmpDir("align-mc-svc-");
  const runtime = path.join(home, "unified-runtime");
  fs.mkdirSync(runtime);
  const spec: ServiceSpec = { ...UNIFIED, alignHome: home, daemon: path.join(runtime, "cli.js"), log: path.join(home, "supervise.log"), commandArgs: ["supervise", "up", "--home", home] };
  const file = path.join(home, "align-supervise.task.xml");
  const run = scriptedRun([
    { argv: ["schtasks", ["/Create", "/TN", "align-supervise", "/XML", file, "/F"]] },
    { argv: ["schtasks", ["/Run", "/TN", "align-supervise"]] },
    { argv: ["schtasks", ["/End", "/TN", "align-supervise"]] },
    { argv: ["schtasks", ["/Delete", "/TN", "align-supervise", "/F"]] },
  ]);
  const port = servicePortFor("win32", run, { env: WIN_ENV });
  const dry = installService(spec, { load: true, dryRun: true }, port);
  assert.deepEqual(dry, { kind: "task_scheduler", file, lines: [`Would write task_scheduler service ${file}.`] });
  assert.equal(fs.existsSync(file), false);
  const done = installService(spec, { load: true, dryRun: false }, port);
  assert.deepEqual(done.lines, [`Wrote task_scheduler service ${file}.`, "Started align-supervise (task_scheduler)."]);
  assert.deepEqual([...fs.readFileSync(file).subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(fs.readFileSync(serviceLauncherFile(spec), "utf8"), serviceLauncher(spec));
  assert.equal(fs.statSync(serviceLauncherFile(spec)).mode & 0o777, 0o600, "the launcher is 0600");
  assert.deepEqual(fs.readFileSync(serviceHostFile(spec)), serviceHostScript(spec), "the host script the task runs");
  assert.equal(fs.statSync(serviceHostFile(spec)).mode & 0o777, 0o600, "the host script is 0600");
  assert.deepEqual(uninstallService("task_scheduler", file, { unload: true, label: UNIFIED_LABEL }, port), ["Stopped align-d (task_scheduler).", `Removed ${file}.`]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(run.calls.length, 4);
  // The legacy service has no Windows form: nothing is written or run.
  const legacy = installService({ ...LEGACY, home }, { load: true, dryRun: false }, servicePortFor("win32", scriptedRun([]), { env: WIN_ENV }));
  assert.equal(legacy.kind, "none");
  assert.equal(legacy.file, null);
});

/** A Windows install of align supervise install (installUnified) in temporary folders, with fakes for the OS parts. */
function win32Install(t: test.TestContext) {
  const root = tmpDir("align-mc-svc-win-");
  const user = path.join(root, "user");
  const sup = path.join(user, "synthetic-align-local");
  fs.mkdirSync(user, { recursive: true });
  const dist = path.join(root, "dist");
  fs.mkdirSync(path.join(dist, "supervision"), { recursive: true });
  fs.writeFileSync(path.join(dist, "cli.js"), "// synthetic runtime\n");
  fs.writeFileSync(path.join(dist, "supervision", "daemon.js"), "// synthetic runtime\n");
  const env = { HOME: user, PATH: "/usr/bin:/bin", ...WIN_ENV };
  const checks: string[] = [];
  const opts = (o: { start?: boolean; run?: RunSync; refuse?: "place" | "secure" } = {}) => ({
    mcp: false, start: o.start === true, guardrails: false, steering: true, wake: false, workspaceHome: path.join(user, ".align"), ingress: { proxy: false, otlp: false },
    os: {
      platform: "win32" as const,
      run: o.run ?? scriptedRun([]),
      checkHome: (home: string, stage: "place" | "secure") => {
        checks.push(`${stage} exists=${fs.existsSync(home)}`);
        return o.refuse === stage ? { ok: false as const, message: `synthetic ${stage} refusal` } : { ok: true as const };
      },
    },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(sup, "unified-runtime");
  const files = { task: path.join(sup, "align-supervise.task.xml"), host: path.join(runtime, "align-d-host.js"), launcher: path.join(runtime, "align-d-launch.mjs") };
  return { root, user, sup, dist, env, checks, opts, files };
}

test("align supervise install on win32 (installUnified): the task XML names the host script it wrote, with the launcher, all 0600", async (t) => {
  const { installUnified } = await import("../../src/supervision/install/unified.ts");
  const w = win32Install(t);
  const lines = await installUnified(w.sup, w.env, w.dist, w.opts());
  assert.deepEqual(w.checks, ["place exists=false", "secure exists=true"], "the place is checked before the home is made");
  for (const f of Object.values(w.files)) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  const xmlText = fs.readFileSync(w.files.task);
  assert.deepEqual([...xmlText.subarray(0, 2)], [0xff, 0xfe]);
  const text = xmlText.subarray(2).toString("utf16le");
  assert.ok(text.includes(`<Command>C:\\Windows\\System32\\wscript.exe</Command>`), text);
  assert.ok(text.includes(`<Arguments>//B //NoLogo //E:JScript &quot;${w.files.host}&quot;</Arguments>`), "the task runs the host script that was written");
  const hostText = fs.readFileSync(w.files.host).subarray(2).toString("utf16le");
  assert.ok(hostText.includes(JSON.stringify(`"${process.execPath}" "${w.files.launcher}"`)), "the host script starts node on the launcher that was written");
  const launcherText = fs.readFileSync(w.files.launcher, "utf8");
  assert.ok(launcherText.includes('"argv":["up","--steering","--home",' + JSON.stringify(w.sup) + "]"), launcherText.slice(0, 400));
  assert.match(fs.readFileSync(path.join(w.sup, "ipc-salt"), "utf8"), /^[a-f0-9]{64}\n?$/);
  const record = JSON.parse(fs.readFileSync(path.join(w.sup, "supervise-install.json"), "utf8"));
  assert.equal(record.service.file, w.files.task);
  assert.equal(lines.at(-1), "Start with align supervise up --steering.");
});

test("align supervise install on win32 with MCP writes the Windows stdio shim (it reads the ipc-salt before connecting), and the profile check reads it back", async (t) => {
  const { installUnified, mcpProfileStatus, planMcpProfile } = await import("../../src/supervision/install/unified.ts");
  const w = win32Install(t);
  // One stdio custom adapter (its MCP entry starts the one shim in the runtime).
  const adapters = path.join(w.sup, "adapters");
  fs.mkdirSync(adapters, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(adapters, "stdio.json"), JSON.stringify({
    id: "synthetic-stdio", mcp_config: { file: "~/stdio-adapter.json", key: "servers", entry: { command: "{{node}}", args: ["{{mcp_stdio}}"] } },
  }));
  await installUnified(w.sup, w.env, w.dist, { ...w.opts(), mcp: true });
  const shim = fs.readFileSync(path.join(w.sup, "unified-runtime", "adapter-mcp.js"), "utf8");
  assert.ok(shim.includes('import { ipcEndpoint } from "./supervision/platform/ipc.js";'), shim);
  assert.ok(shim.includes(`ipcEndpoint(${JSON.stringify(w.sup)}, "win32");`), shim);
  assert.ok(shim.endsWith(`await runStdio(${JSON.stringify(ipcEndpoint(w.sup, "win32"))});\n`), "the salted pipe name, not a socket path");
  assert.match(ipcEndpoint(w.sup, "win32"), /^\\\\\.\\pipe\\align-supervise-[a-f0-9]+$/);
  const stdio = (plan: { registrations: { name: string; profile: string }[] }) => plan.registrations.find((r) => r.name === "synthetic-stdio")?.profile;
  assert.equal(stdio(mcpProfileStatus(w.sup, w.env, "win32")), "default", "not \"changed\"");
  // Switching to the mission profile rewrites the shim with the Windows preamble kept.
  const mission = planMcpProfile(w.sup, w.env, "mission", "win32").writes.find((x) => x.file.endsWith("adapter-mcp.js"));
  assert.ok(mission, "the shim is planned");
  const after = mission.after.toString("utf8");
  assert.ok(after.includes(`ipcEndpoint(${JSON.stringify(w.sup)}, "win32");`) && after.includes(', false, process.cwd(), undefined, "mission");'), after);
});

test("align supervise install on win32 with --start registers the task with schtasks after writing it", async (t) => {
  const { installUnified } = await import("../../src/supervision/install/unified.ts");
  const w = win32Install(t);
  const run = scriptedRun([
    { argv: ["schtasks", ["/Create", "/TN", "align-supervise", "/XML", w.files.task, "/F"]] },
    { argv: ["schtasks", ["/Run", "/TN", "align-supervise"]] },
  ]);
  const lines = await installUnified(w.sup, w.env, w.dist, w.opts({ start: true, run }));
  assert.equal(run.calls.length, 2);
  assert.ok(lines.includes("Started align-supervise (task_scheduler)."), lines.join("\n"));
  for (const f of Object.values(w.files)) assert.equal(fs.existsSync(f), true, f);
});

test("installedService: whether the service this home installed starts at sign-in, and with which options, on each system", async (t) => {
  const { installedService, installUnified } = await import("../../src/supervision/install/unified.ts");
  for (const platform of ["darwin", "linux", "win32"] as const) {
    for (const start of [false, true]) {
      const w = win32Install(t);
      const ran: string[] = [];
      const run = ((file: string, args: readonly string[]) => (ran.push([file, ...args].join(" ")), "")) as unknown as RunSync;
      const opts = w.opts({ start, run });
      await installUnified(w.sup, w.env, w.dist, { ...opts, guardrails: true, os: { ...opts.os, platform } });
      const got = installedService(w.sup, platform);
      assert.deepEqual([got?.atLogin, got?.flags], [start, ["--guardrails", "--steering"]], `${platform} start=${start}`);
      assert.equal(fs.existsSync(got!.file), true);
      // Changed by hand: no longer the service Align wrote, so nothing is started from it.
      fs.appendFileSync(got!.file, "\n");
      assert.equal(installedService(w.sup, platform), null);
    }
  }
  assert.equal(installedService(path.join(tmpDir("align-mc-svc-none-"), "sup"), "darwin"), null);
});

test("align supervise install on win32: a refused place creates nothing; a failed install removes the task XML, host script and launcher", async (t) => {
  const { installUnified } = await import("../../src/supervision/install/unified.ts");
  const refused = win32Install(t);
  await assert.rejects(installUnified(refused.sup, refused.env, refused.dist, refused.opts({ refuse: "place" })), { message: "synthetic place refusal" });
  assert.deepEqual(refused.checks, ["place exists=false"]);
  assert.equal(fs.existsSync(refused.sup), false, "the refused home was not created");

  const secured = win32Install(t);
  await assert.rejects(installUnified(secured.sup, secured.env, secured.dist, secured.opts({ refuse: "secure" })), { message: "synthetic secure refusal" });
  assert.deepEqual(fs.readdirSync(secured.sup), [], "only the empty home: no salt, runtime or task");

  // The install record cannot be written (a folder holds its name): everything written before it is taken back.
  const w = win32Install(t);
  fs.mkdirSync(path.join(w.sup, "supervise-install.json"), { recursive: true });
  await assert.rejects(installUnified(w.sup, w.env, w.dist, w.opts()));
  for (const f of Object.values(w.files)) assert.equal(fs.existsSync(f), false, f);
  assert.equal(fs.existsSync(path.join(w.sup, "unified-runtime")), false);
});

test("installService with a darwin port writes the base plist bytes and runs launchctl; a failed start prints the foreground command", () => {
  const home = tmpDir("align-mc-svc-");
  const spec: ServiceSpec = { ...UNIFIED, home };
  const file = path.join(home, "Library", "LaunchAgents", "align-supervise.plist");
  const run = scriptedRun([
    { argv: ["launchctl", ["bootout", "gui/501/align-supervise"]] },
    ...[0, 1, 2, 3, 4].map(() => ({ argv: ["launchctl", ["bootstrap", "gui/501", file]] as [string, string[]], fail: "Bootstrap failed: 5: Input/output error" })),
  ]);
  const r = installService(spec, { load: true, dryRun: false }, servicePortFor("darwin", run, { uid: () => 501, sleep: () => {} }));
  assert.equal(fs.readFileSync(file, "utf8"), launchdPlist(spec));
  assert.deepEqual(r.lines, [
    `Wrote launchd service ${file}.`,
    "Could not start the launchd service (Bootstrap failed: 5: Input/output error). Run `align supervise up --guardrails --wake` to start in the foreground.",
  ]);
  const noLoad = installService({ ...spec, home: tmpDir("align-mc-svc-") }, { load: false, dryRun: false }, servicePortFor("darwin", scriptedRun([])));
  assert.equal(noLoad.lines[1], "Service not started (ALIGN_NO_SERVICE=1 or --no-service).");
});

test("service.ts text has no em or en dashes", () => {
  const src = fs.readFileSync(new URL("../../src/supervision/install/service.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /[\u2013\u2014]/);
});
