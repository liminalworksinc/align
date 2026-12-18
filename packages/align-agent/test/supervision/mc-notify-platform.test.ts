// Desktop notification adapters (platform/notify.ts) for darwin, linux, win32 and other platforms, all through a fake
// runner: no test here runs osascript, notify-send or PowerShell, and none shows a real banner. The real runner is
// tested only against this Node binary running a one-line synthetic script, with its env from mcChildEnv. All titles,
// bodies, paths and environment values in this file are SYNTHETIC.
//
// Case 6, engine half (PR 5): engine/notify.ts reaches the OS notifier only through notifyPortFor, which it re-exports;
// its text never names child_process, and importing it (in this process and in a fresh Node process, so every module
// it pulls in runs its top level) starts no program.
import "./mc-support/no-network.ts";
import { mcChildEnv, shimRuns } from "./mc-support/no-network.ts";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./helpers.ts";
import {
  WIN_TOAST_SCRIPT, notifyPortFor, realNotifyRunner, type NotifyRunner,
} from "../../src/supervision/platform/notify.ts";
import * as engineNotify from "../../src/supervision/engine/notify.ts";

interface RunCall { file: string; args: string[]; opts: { timeoutMs: number; env: NodeJS.ProcessEnv } }

/** A runner that records every call and answers with `result` (default: exit 0). Runs nothing. */
function fakeRunner(result: { code: number | null; error: string | null } | (() => Promise<never>) = { code: 0, error: null }): NotifyRunner & { calls: RunCall[] } {
  const calls: RunCall[] = [];
  const run = async (file: string, args: string[], opts: { timeoutMs: number; env: NodeJS.ProcessEnv }) => {
    calls.push({ file, args: [...args], opts });
    if (typeof result === "function") return result();
    return result;
  };
  return Object.assign(run, { calls });
}

const OSA = ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run"];

test("importing the module and building ports runs nothing; realNotifyRunner is never called here", async () => {
  // Every way to start a program is counted: a fresh copy of the module is imported while child_process is replaced,
  // and ports are built and asked available() on every platform, with and without an injected PATH lookup.
  const starters = ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync", "fork"] as const;
  const started: string[] = [];
  const mocks = starters.map((name) => mock.method(childProcess, name, (() => {
    started.push(name);
    throw new Error("a test must not start a program here");
  }) as never));
  syncBuiltinESMExports();
  const before = shimRuns().length;
  try {
    const fresh = await import(`../../src/supervision/platform/notify.ts?fresh=${Date.now()}`);
    assert.equal(typeof fresh.notifyPortFor, "function");
    assert.equal(typeof fresh.realNotifyRunner, "function", "exported; its runner never runs a real notifier in tests");
    const run = fakeRunner();
    const find = () => "/usr/bin/notify-send";
    for (const platform of ["darwin", "linux", "win32", "freebsd"] as NodeJS.Platform[]) {
      const env = { DISPLAY: ":0", SystemRoot: "C:\\Windows", PATH: "/usr/bin" };
      fresh.notifyPortFor(platform, { env, run, findOnPath: find }).available();
      fresh.notifyPortFor(platform, { env }).available();
      await fresh.notifyPortFor(platform, { env, run, findOnPath: find }).show("t", "b", "low");
    }
    fresh.realNotifyRunner();
    assert.deepEqual(started, [], "no child_process call");
    assert.equal(shimRuns().length, before, "no outside program ran");
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
});

const ENGINE_NOTIFY = fileURLToPath(new URL("../../src/supervision/engine/notify.ts", import.meta.url));

test("case 6, engine half: engine/notify.ts re-exports notifyPortFor, never names child_process, and importing it starts nothing", async () => {
  assert.equal(engineNotify.notifyPortFor, notifyPortFor, "the platform port, re-exported as is");
  const text = fs.readFileSync(ENGINE_NOTIFY, "utf8");
  assert.doesNotMatch(text, /child_process/);
  assert.match(text, /^export \{ notifyPortFor, type NotifyPort \} from "\.\.\/platform\/notify\.ts";$/m);
  // In this process: a fresh copy of engine/notify.ts is imported while every child_process starter throws.
  const starters = ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync", "fork"] as const;
  const started: string[] = [];
  const mocks = starters.map((name) => mock.method(childProcess, name, (() => {
    started.push(name);
    throw new Error("a test must not start a program here");
  }) as never));
  syncBuiltinESMExports();
  const before = shimRuns().length;
  try {
    const fresh = await import(`../../src/supervision/engine/notify.ts?fresh=${Date.now()}`);
    assert.equal(typeof fresh.enqueueNotification, "function");
    assert.equal(typeof fresh.notifyPortFor, "function");
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(started, [], "no child_process call");
  // In a fresh Node process, where nothing is cached: the starters are replaced before the import, and the count of
  // calls is printed.
  const probe = [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "let n = 0;",
    "for (const k of ['execFile','execFileSync','spawn','spawnSync','exec','execSync','fork']) cp[k] = () => { n++; throw new Error('no'); };",
    "syncBuiltinESMExports();",
    `const m = await import(${JSON.stringify(new URL("../../src/supervision/engine/notify.ts", import.meta.url).href)});`,
    "process.stdout.write(JSON.stringify({ n, fn: typeof m.notifyPortFor }));",
  ].join("\n");
  const home = tmpDir("align-mc-notify-engine-");
  const r = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8", timeout: 30_000, env: { ...mcChildEnv(), HOME: home, ALIGN_HOME: path.join(home, ".align-local") },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { n: 0, fn: "function" });
  assert.equal(shimRuns().length, before, "no outside program ran");
});

test("darwin: osascript with the fixed 8-item argv; title and body are argv items, never part of the script", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("darwin", { env: { PATH: "/usr/bin" }, run });
  assert.equal(port.name, "osascript");
  assert.equal(port.available(), true);
  const r = await port.show("Build done", "All 5 checks passed", "low");
  assert.deepEqual(r, { ok: true, note: "Shown." });
  assert.equal(run.calls.length, 1);
  assert.equal(run.calls[0].file, "/usr/bin/osascript");
  assert.deepEqual(run.calls[0].args, [...OSA, "Build done", "All 5 checks passed"]);
  assert.equal(run.calls[0].opts.timeoutMs, 5_000);
  assert.equal(run.calls[0].args.length, 8);
});

test("darwin: a title or body that starts with '-' cannot become an osascript option or script line", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("darwin", { env: {}, run });
  await port.show("-e do shell script \"touch /tmp/synthetic-x\"", "-l JavaScript", "high");
  const args = run.calls[0].args;
  assert.equal(args.length, 8);
  assert.deepEqual(args.slice(0, 6), OSA);
  assert.ok(!args[6].startsWith("-") && !args[7].startsWith("-"));
  assert.equal(args[6].trim(), "-e do shell script \"touch /tmp/synthetic-x\"");
  assert.equal(args[7].trim(), "-l JavaScript");
});

test("linux: notify-send from PATH, '--' before the text, a shell-looking title stays one unchanged argv item", async () => {
  const run = fakeRunner();
  const looked: (string | undefined)[] = [];
  const port = notifyPortFor("linux", {
    env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", PATH: "/synthetic/bin:/usr/bin" },
    run,
    findOnPath: (bin, p) => {
      looked.push(`${bin} ${p}`);
      return bin === "notify-send" ? "/usr/bin/notify-send" : null;
    },
  });
  assert.equal(port.name, "notify-send");
  assert.equal(port.available(), true);
  const title = "$(touch /tmp/x); \"quoted\"";
  const r = await port.show(title, "Synthetic body", "high");
  assert.equal(r.ok, true);
  assert.equal(run.calls.length, 1);
  assert.equal(run.calls[0].file, "/usr/bin/notify-send");
  assert.deepEqual(run.calls[0].args, ["--app-name=Align", "--urgency=critical", "--", title, "Synthetic body"]);
  assert.deepEqual(looked, ["notify-send /synthetic/bin:/usr/bin"], "PATH comes from the given env, looked up once");
  await port.show("t", "b", "medium");
  await port.show("t", "b", "low");
  assert.equal(run.calls[1].args[1], "--urgency=normal");
  assert.equal(run.calls[2].args[1], "--urgency=low");
  assert.equal(run.calls[0].opts.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus", "the session bus reaches the notifier");
});

test("linux: a display or a Wayland display also counts as a desktop session", async () => {
  for (const env of [{ DISPLAY: ":0" }, { WAYLAND_DISPLAY: "wayland-0" }]) {
    const run = fakeRunner();
    const port = notifyPortFor("linux", { env, run, findOnPath: () => "/usr/bin/notify-send" });
    assert.equal(port.available(), true, JSON.stringify(env));
    assert.equal((await port.show("t", "b", "low")).ok, true);
  }
});

test("linux: no session bus and no display (SSH, headless) -> unavailable, show runs nothing", async () => {
  const run = fakeRunner();
  let lookups = 0;
  const port = notifyPortFor("linux", { env: { PATH: "/usr/bin" }, run, findOnPath: () => { lookups++; return "/usr/bin/notify-send"; } });
  assert.equal(port.available(), false);
  const r = await port.show("Build done", "body", "high");
  assert.equal(r.ok, false);
  assert.match(r.note, /No desktop session/);
  assert.equal(run.calls.length, 0);
  assert.equal(lookups, 0, "no PATH lookup is needed to know there is no desktop");
});

test("linux: notify-send not on PATH -> unavailable with a fixed note, zero runner calls", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("linux", { env: { DISPLAY: ":0", PATH: "/synthetic/empty" }, run, findOnPath: () => null });
  assert.equal(port.available(), false);
  const r = await port.show("t", "b", "medium");
  assert.deepEqual(r, { ok: false, note: "notify-send is not installed, so Align cannot show desktop notifications." });
  assert.equal(run.calls.length, 0);
});

test("linux: the default PATH lookup finds an executable file in an absolute PATH folder only", { skip: process.platform === "win32" ? "file modes (no Windows runner)" : false }, () => {
  // A synthetic notify-send that is never run: available() only looks for it.
  const dir = tmpDir("align-mc-notify-path-");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "notify-send"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  const port = (PATH: string) => notifyPortFor("linux", { env: { DISPLAY: ":0", PATH } });
  assert.equal(port(`/synthetic/no-such-dir${path.delimiter}${bin}`).available(), true);
  // The same folder written relative to the working folder does not count.
  assert.equal(port(path.relative(process.cwd(), bin)).available(), false);
  // A folder named notify-send, or a file that is not executable, is no notifier.
  const asDir = path.join(dir, "dir-bin");
  fs.mkdirSync(path.join(asDir, "notify-send"), { recursive: true });
  assert.equal(port(asDir).available(), false);
  const plain = path.join(dir, "plain-bin");
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, "notify-send"), "synthetic\n", { mode: 0o644 });
  assert.equal(port(plain).available(), false);
});

test("linux: without an injected findOnPath, the default PATH lookup is used and a missing tool runs nothing", async () => {
  const before = shimRuns().length;
  const port = notifyPortFor("linux", { env: { DISPLAY: ":0", PATH: "/synthetic/no-such-dir" } });
  assert.equal(port.available(), false);
  const r = await port.show("t", "b", "low");
  assert.equal(r.ok, false);
  assert.equal(shimRuns().length, before);
});

test("win32: PowerShell from SystemRoot, script by -EncodedCommand, title and body only in env, never in argv or the script", async () => {
  const run = fakeRunner();
  const title = "CI failed on pull request #12";
  const body = "Synthetic body with 'quotes' and <xml/> & $(subexpr)";
  const env = { SystemRoot: "C:\\Windows", PATH: "C:\\synthetic\\repo;C:\\Windows\\System32" };
  const port = notifyPortFor("win32", { env, run });
  assert.equal(port.name, "powershell-toast");
  assert.equal(port.available(), true);
  const r = await port.show(title, body, "high");
  assert.equal(r.ok, true);
  assert.equal(run.calls.length, 1);
  const call = run.calls[0];
  assert.equal(call.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(call.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand"]);
  assert.equal(call.args.length, 6);
  const decoded = Buffer.from(call.args[5], "base64").toString("utf16le");
  assert.equal(decoded, WIN_TOAST_SCRIPT);
  for (const text of [title, body, "pull request", "Synthetic body"]) {
    assert.ok(!decoded.includes(text), `script must not contain ${text}`);
    assert.ok(!call.args.some((a) => a.includes(text)), `argv must not contain ${text}`);
  }
  assert.equal(call.opts.env.ALIGN_NOTIFY_TITLE, title);
  assert.equal(call.opts.env.ALIGN_NOTIFY_BODY, body);
  assert.equal(call.opts.env.PATH, env.PATH, "the rest of the env is passed through");
  assert.match(WIN_TOAST_SCRIPT, /\$env:ALIGN_NOTIFY_TITLE/);
  assert.match(WIN_TOAST_SCRIPT, /\$env:ALIGN_NOTIFY_BODY/);
  assert.match(WIN_TOAST_SCRIPT, /ToastText02/);
});

test("win32: the variable name is matched without regard to case; no SystemRoot or a non-drive path -> unavailable", async () => {
  const run = fakeRunner();
  const lower = notifyPortFor("win32", { env: { SYSTEMROOT: "D:\\Win" }, run });
  await lower.show("t", "b", "low");
  assert.equal(run.calls[0].file, "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  // The note says what is wrong: not set, or set to something that is not a local drive path.
  const unset = "The Windows folder (SystemRoot) is not set, so Align cannot find Windows PowerShell.";
  const notDrive = "The Windows folder (SystemRoot) is not a local drive path, so Align cannot find Windows PowerShell.";
  for (const [env, note] of [
    [{}, unset], [{ SystemRoot: "" }, unset], [{ PATH: "C:\\Windows" }, unset],
    [{ SystemRoot: "\\\\synthetic-host\\share" }, notDrive], [{ SystemRoot: "Windows" }, notDrive], [{ systemroot: "C:Windows" }, notDrive],
    [{ SystemRoot: "C:\\Win\0dows" }, notDrive],
  ] as [NodeJS.ProcessEnv, string][]) {
    const r2 = fakeRunner();
    const port = notifyPortFor("win32", { env, run: r2 });
    assert.equal(port.available(), false, JSON.stringify(env));
    assert.deepEqual(await port.show("t", "b", "high"), { ok: false, note }, JSON.stringify(env));
    assert.equal(r2.calls.length, 0);
  }
});

test("other platforms (freebsd, openbsd, aix) -> 'none', never available, show runs nothing", async () => {
  for (const platform of ["freebsd", "openbsd", "aix", "android"] as NodeJS.Platform[]) {
    const run = fakeRunner();
    const port = notifyPortFor(platform, { env: { DISPLAY: ":0" }, run });
    assert.equal(port.name, "none");
    assert.equal(port.available(), false);
    const r = await port.show("t", "b", "high");
    assert.equal(r.ok, false);
    assert.equal(run.calls.length, 0);
  }
});

test("control, bidi override and isolate characters are removed, line breaks folded, lengths capped", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("darwin", { env: {}, run });
  const title = "Build\u202e evil\u2066x\u2069\u200f\r\nline two\u0007\u0000\u009b";
  const body = "Body\tline\u2028next\u0085end\u001b[31m red";
  await port.show(title, body, "medium");
  const [t, b] = run.calls[0].args.slice(6);
  assert.equal(t, "Build evilx line two");
  assert.equal(b, "Body line next end[31m red");
  for (const s of [t, b]) assert.ok(!/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(s), JSON.stringify(s));

  await port.show("T".repeat(500), "B".repeat(5_000), "low");
  const [t2, b2] = run.calls[1].args.slice(6);
  assert.equal(Array.from(t2).length, 120);
  assert.ok(t2.endsWith("..."));
  assert.equal(Array.from(b2).length, 600);
  assert.ok(b2.endsWith("..."));

  // Caps count code points, not UTF-16 units, so a character outside the BMP is never cut in half.
  await port.show("\u{1F600}".repeat(200), "ok", "low");
  const t3 = run.calls[2].args[6];
  assert.equal(Array.from(t3).length, 120);
  assert.equal(t3.toWellFormed(), t3);

  // A title that cleans down to nothing becomes "Align".
  await port.show("\u202e\u0000\r\n", "b", "low");
  assert.equal(run.calls[3].args[6], "Align");
});

test("invisible format characters (zero-width, soft hyphen, BOM, tag characters) are removed too", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("darwin", { env: {}, run });
  const tags = Array.from("hidden", (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
  await port.show("Bu\u200bild\u00ad\u2060 done\ufeff", `ok${tags}\u200d`, "low");
  const [t, b] = run.calls[0].args.slice(6);
  assert.equal(t, "Build done");
  assert.equal(b, "ok");
});

test("invisible characters that are not format characters (variation selectors, fillers) are removed; one emoji U+FE0F stays", async () => {
  // A payload spelled in variation selectors (one per byte), as in the emoji-smuggling technique.
  const payload = Array.from(new TextEncoder().encode("synthetic hidden note"), (b) => String.fromCodePoint(b < 16 ? 0xfe00 + b : 0xe0100 + b - 16)).join("");
  for (const platform of ["darwin", "win32"] as NodeJS.Platform[]) {
    const run = fakeRunner();
    const port = notifyPortFor(platform, { env: { SystemRoot: "C:\\Windows" }, run });
    await port.show(`Build log${payload}`, "Body\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0 text \u2705\ufe0f\ufe0f ok\ufe0f", "low");
    const [t, b] = platform === "darwin" ? run.calls[0].args.slice(6) : [run.calls[0].opts.env.ALIGN_NOTIFY_TITLE, run.calls[0].opts.env.ALIGN_NOTIFY_BODY];
    assert.equal(t, "Build log", platform);
    assert.equal(b, "Body text \u2705\ufe0f ok", platform);
  }
});

test("the cap cuts between grapheme clusters: a flag that straddles the cap is dropped whole, never split", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("darwin", { env: {}, run });
  const flag = "\u{1F1FA}\u{1F1F8}";
  await port.show(`${"a".repeat(116)}${flag}xyz`, "ok", "low");
  const t = run.calls[0].args[6];
  assert.equal(t, `${"a".repeat(116)}...`);
  assert.ok(!/\p{Regional_Indicator}/u.test(t), "no half flag is left");
  // A flag that fits is kept whole.
  await port.show(`${"a".repeat(110)}${flag}${"b".repeat(20)}`, "ok", "low");
  assert.ok(run.calls[1].args[6].includes(flag));
});

test("linux: the body is escaped for notify-send markup (&, <, >); the title is passed as is", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("linux", { env: { DISPLAY: ":0" }, run, findOnPath: () => "/usr/bin/notify-send" });
  await port.show("Title <b>x</b>", "<a href=\"https://example.test/x\">open</a> & <img src=\"file:///synthetic.png\"/>", "low");
  const [title, body] = run.calls[0].args.slice(3);
  assert.equal(title, "Title <b>x</b>");
  assert.equal(body, "&lt;a href=\"https://example.test/x\"&gt;open&lt;/a&gt; &amp; &lt;img src=\"file:///synthetic.png\"/&gt;");
  assert.ok(!body.includes("<") && !body.includes(">"));
  // Other platforms get the body unchanged (osascript and the Windows toast do not read markup).
  const mac = fakeRunner();
  await notifyPortFor("darwin", { env: {}, run: mac }).show("t", "a < b & c", "low");
  assert.equal(mac.calls[0].args[7], "a < b & c");
});

test("linux: notify-send installed after a failed lookup is found on the next show", async () => {
  const run = fakeRunner();
  let installed = false;
  let lookups = 0;
  const port = notifyPortFor("linux", { env: { DISPLAY: ":0" }, run, findOnPath: () => (lookups++, installed ? "/usr/bin/notify-send" : null) });
  assert.equal(port.available(), false);
  assert.equal((await port.show("t", "b", "low")).ok, false);
  installed = true;
  assert.equal(port.available(), true);
  assert.equal((await port.show("t", "b", "low")).ok, true);
  const seen = lookups;
  await port.show("t", "b", "low");
  assert.equal(lookups, seen, "a found path is kept");
});

test("win32 env text is cleaned and capped the same way", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("win32", { env: { SystemRoot: "C:\\Windows" }, run });
  await port.show("A\u202eB\r\nC", "x".repeat(2_000), "low");
  assert.equal(run.calls[0].opts.env.ALIGN_NOTIFY_TITLE, "AB C");
  assert.equal(Array.from(run.calls[0].opts.env.ALIGN_NOTIFY_BODY as string).length, 600);
});

test("runner failures give { ok: false } with a fixed note that never repeats the text", async () => {
  const cases: [Parameters<typeof fakeRunner>[0], RegExp][] = [
    [{ code: null, error: "not_started" }, /could not be started/],
    [{ code: null, error: "timed_out" }, /did not finish in time/],
    [{ code: 1, error: null }, /reported an error/],
    [{ code: null, error: "output_too_large" }, /reported an error/],
    [{ code: null, error: "signal" }, /reported an error/],
    [() => Promise.reject(new Error("spawn /usr/bin/osascript ENOENT secret-title")), /could not be started/],
  ];
  for (const [result, note] of cases) {
    const run = fakeRunner(result);
    const port = notifyPortFor("darwin", { env: {}, run });
    const r = await port.show("secret-title", "secret-body", "high");
    assert.equal(r.ok, false);
    assert.match(r.note, note);
    assert.ok(!r.note.includes("secret") && !r.note.includes("/usr/bin"), r.note);
  }
  const throwing: NotifyRunner = () => {
    throw new Error("sync failure");
  };
  const r = await notifyPortFor("darwin", { env: {}, run: throwing }).show("t", "b", "low");
  assert.deepEqual(r, { ok: false, note: "The desktop notifier could not be started." });
});

test("an unknown severity is shown as low", async () => {
  const run = fakeRunner();
  const port = notifyPortFor("linux", { env: { DISPLAY: ":0" }, run, findOnPath: () => "/usr/bin/notify-send" });
  await port.show("t", "b", "urgent" as unknown as "low");
  assert.equal(run.calls[0].args[1], "--urgency=low");
});

// The real runner, against this Node binary only (a synthetic one-line script, env from mcChildEnv). Only the timeout
// case waits, for execFile's own 100 ms timer; its result does not depend on timing (the child never exits by itself).
const node = process.execPath;
const childOpts = (): { timeoutMs: number; env: NodeJS.ProcessEnv } => ({ timeoutMs: 20_000, env: mcChildEnv() });

test("realNotifyRunner: exit 0 and a non-zero exit code are reported as codes", async () => {
  const run = realNotifyRunner();
  assert.deepEqual(await run(node, ["-e", "process.exit(0)"], childOpts()), { code: 0, error: null });
  assert.deepEqual(await run(node, ["-e", "process.exit(3)"], childOpts()), { code: 3, error: null });
});

test("realNotifyRunner: the child gets exactly opts.env (the Windows title and body travel only there)", async () => {
  const run = realNotifyRunner();
  const check = "process.exit(process.env.ALIGN_NOTIFY_TITLE === 'Synthetic title' ? 0 : 7)";
  assert.deepEqual(await run(node, ["-e", check], { timeoutMs: 20_000, env: { ...mcChildEnv(), ALIGN_NOTIFY_TITLE: "Synthetic title" } }), { code: 0, error: null });
  assert.deepEqual(await run(node, ["-e", check], childOpts()), { code: 7, error: null }, "the check tells the two apart");
});

test("realNotifyRunner: a program that is not there is not_started", async () => {
  const run = realNotifyRunner();
  assert.deepEqual(await run("/synthetic/no-such-dir/notify-send", ["--", "t", "b"], childOpts()), { code: null, error: "not_started" });
});

test("realNotifyRunner: more than 64 KB of output is output_too_large", async () => {
  const run = realNotifyRunner();
  assert.deepEqual(await run(node, ["-e", "process.stdout.write('x'.repeat(70 * 1024))"], childOpts()), { code: null, error: "output_too_large" });
});

test("realNotifyRunner: a program ended by a signal it did not get from the timeout is a signal error, not a timeout", { skip: process.platform === "win32" ? "POSIX signals only (no Windows runner)" : false }, async () => {
  const run = realNotifyRunner();
  assert.deepEqual(await run(node, ["-e", "process.kill(process.pid, 'SIGKILL')"], childOpts()), { code: null, error: "signal" });
});

test("realNotifyRunner: a program stopped at the timeout is timed_out, not a signal error", async () => {
  const run = realNotifyRunner();
  assert.deepEqual(await run(node, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 100, env: mcChildEnv() }), { code: null, error: "timed_out" });
});
