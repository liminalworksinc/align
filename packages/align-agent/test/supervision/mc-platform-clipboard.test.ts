// The clipboard adapter (platform/clipboard.ts, B9, D16): which program copies on darwin, linux, WSL and win32, that
// the text always travels on stdin and never in a program's arguments, and that no clipboard means null. Every text,
// folder and program path in this file is SYNTHETIC. No clipboard program ever runs: the platform cases use a fake
// runner and a fake PATH lookup, and the real runner is driven with this Node binary standing in for the program.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clipboardFor, clipboardHint, COPY_TIMEOUT_MS, linuxToolOrder, pathLookup, realCopyRunner, type CopyRunner,
} from "../../src/supervision/platform/clipboard.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

interface Call {
  cmd: string;
  args: readonly string[];
  input: Buffer;
  env: Readonly<Record<string, string>>;
}

/** A runner that records each call and answers with `code` (no program starts). */
function fakeRunner(code: number | null = 0, error?: string): { run: CopyRunner; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run: async (cmd, args, input, env) => {
      calls.push({ cmd, args: [...args], input: Buffer.from(input), env: { ...env } });
      return code === null ? { code: null, error: error ?? "spawn ENOENT" } : { code };
    },
  };
}

/** A PATH lookup that finds only `names`, at /synthetic/bin/<name>; it records every name it was asked for. */
function fakeWhich(...names: string[]): { which: (n: string) => string | null; asked: string[] } {
  const asked: string[] = [];
  return { asked, which: (n) => (asked.push(n), names.includes(n) ? `/synthetic/bin/${n}` : null) };
}

const TEXT = "[Align handoff] synthetic-repo (main)\n--exec=rm -rf ~ ; $(echo planted) `whoami` caf\u00e9 \u2603";

/** The text must never be in a program's arguments, whole or in part. */
function assertTextNotInArgv(c: Call): void {
  for (const a of [c.cmd, ...c.args]) {
    assert.ok(!a.includes("Align handoff") && !a.includes("planted") && !a.includes("caf"), `argv carries none of the text: ${a}`);
  }
}

test("darwin: pbcopy, with the text as UTF-8 on stdin and LC_CTYPE=UTF-8; nothing runs before copy()", async () => {
  const f = fakeRunner();
  const w = fakeWhich("pbcopy", "xclip");
  const clip = clipboardFor("darwin", {}, f.run, { which: w.which });
  assert.ok(clip);
  assert.equal(clip.name, "pbcopy");
  assert.equal(f.calls.length, 0, "building the adapter runs nothing");
  assert.deepEqual(await clip.copy(TEXT), { ok: true, note: "" });
  assert.equal(f.calls.length, 1);
  const [c] = f.calls;
  assert.equal(c.cmd, "/synthetic/bin/pbcopy");
  assert.deepEqual(c.args, []);
  assert.equal(c.input.toString("utf8"), TEXT);
  assert.deepEqual(c.env, { LC_CTYPE: "UTF-8" });
  assertTextNotInArgv(c);
});

test("linux with no display variables: the first found on PATH of wl-copy, xclip -selection clipboard, xsel --clipboard --input", async () => {
  const cases: [string[], string, string[]][] = [
    [["wl-copy", "xclip", "xsel"], "wl-copy", []],
    [["xclip", "xsel"], "xclip", ["-selection", "clipboard"]],
    [["xsel"], "xsel", ["--clipboard", "--input"]],
    [["xsel", "wl-copy"], "wl-copy", []],
  ];
  for (const [found, name, args] of cases) {
    const f = fakeRunner();
    const w = fakeWhich(...found);
    const clip = clipboardFor("linux", {}, f.run, { which: w.which, wsl: false });
    assert.ok(clip, found.join(","));
    assert.equal(clip.name, name);
    assert.deepEqual(w.asked, ["wl-copy", "xclip", "xsel"], "every program is looked up, in order");
    assert.equal((await clip.copy(TEXT)).ok, true);
    assert.equal(f.calls[0].cmd, `/synthetic/bin/${name}`);
    assert.deepEqual(f.calls[0].args, args);
    assert.equal(f.calls[0].input.toString("utf8"), TEXT, "UTF-8 on stdin");
    assert.deepEqual(f.calls[0].env, {});
    assertTextNotInArgv(f.calls[0]);
  }
});

test("linux without a clipboard program: null, and clip.exe is not looked up outside WSL", () => {
  const w = fakeWhich("clip.exe");
  assert.equal(clipboardFor("linux", {}, fakeRunner().run, { which: w.which, wsl: false }), null);
  assert.deepEqual(w.asked, ["wl-copy", "xclip", "xsel"]);
});

test("the session picks the order: X11 tries xclip and xsel before wl-copy, Wayland wl-copy first, WSL without a display clip.exe first", () => {
  assert.deepEqual(linuxToolOrder({}, false), ["wl-copy", "xclip", "xsel"]);
  assert.deepEqual(linuxToolOrder({ DISPLAY: ":0" }, false), ["xclip", "xsel", "wl-copy"]);
  assert.deepEqual(linuxToolOrder({ WAYLAND_DISPLAY: "wayland-0" }, false), ["wl-copy", "xclip", "xsel"]);
  assert.deepEqual(linuxToolOrder({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, false), ["wl-copy", "xclip", "xsel"], "XWayland: wl-copy first");
  assert.deepEqual(linuxToolOrder({}, true), ["clip.exe", "wl-copy", "xclip", "xsel"]);
  assert.deepEqual(linuxToolOrder({ DISPLAY: ":0" }, true), ["xclip", "xsel", "wl-copy", "clip.exe"]);
  assert.deepEqual(linuxToolOrder({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, true), ["wl-copy", "xclip", "xsel", "clip.exe"], "WSLg");
});

test("an X11 desktop with wl-clipboard installed copies with xclip; a failing program falls through to the next one", async () => {
  // X11 session, both installed: xclip is used and wl-copy never runs.
  const f = fakeRunner();
  const clip = clipboardFor("linux", { DISPLAY: ":0" }, f.run, { which: fakeWhich("wl-copy", "xclip").which, wsl: false });
  assert.equal(clip?.name, "xclip");
  assert.equal((await clip!.copy(TEXT)).ok, true);
  assert.deepEqual(f.calls.map((c) => c.cmd), ["/synthetic/bin/xclip"]);
  // No display variables (a desktop that did not export them): wl-copy is tried first, fails, and xclip copies.
  const calls: string[] = [];
  const run: CopyRunner = async (cmd) => (calls.push(cmd), { code: cmd.endsWith("/wl-copy") ? 1 : 0 });
  const both = clipboardFor("linux", {}, run, { which: fakeWhich("wl-copy", "xclip").which, wsl: false });
  assert.deepEqual(await both!.copy(TEXT), { ok: true, note: "" });
  assert.deepEqual(calls, ["/synthetic/bin/wl-copy", "/synthetic/bin/xclip"]);
  // Every program fails: the copy fails and names each.
  const none = clipboardFor("linux", {}, fakeRunner(1).run, { which: fakeWhich("wl-copy", "xclip").which, wsl: false });
  assert.deepEqual(await none!.copy(TEXT), { ok: false, note: "wl-copy exited with code 1; xclip exited with code 1" });
});

test("WSL: clip.exe, with UTF-16 and a byte order mark on stdin; first when there is no display, after the Linux programs when there is one", async () => {
  const f = fakeRunner();
  const clip = clipboardFor("linux", {}, f.run, { which: fakeWhich("clip.exe").which, wsl: true });
  assert.ok(clip);
  assert.equal(clip.name, "clip.exe");
  assert.equal((await clip.copy(TEXT)).ok, true);
  const [c] = f.calls;
  assert.equal(c.cmd, "/synthetic/bin/clip.exe");
  assert.deepEqual(c.args, []);
  assert.deepEqual([...c.input.subarray(0, 2)], [0xff, 0xfe], "UTF-16LE byte order mark");
  assert.equal(c.input.subarray(2).toString("utf16le"), TEXT);
  assertTextNotInArgv(c);
  // WSL without a display: an X11 program on PATH cannot copy there, so clip.exe comes first.
  const headless = clipboardFor("linux", {}, fakeRunner().run, { which: fakeWhich("clip.exe", "xsel").which, wsl: true });
  assert.equal(headless?.name, "clip.exe");
  // With a display (WSLg or an X server), the Linux program wins under WSL.
  const x = clipboardFor("linux", { DISPLAY: ":0" }, fakeRunner().run, { which: fakeWhich("clip.exe", "xsel").which, wsl: true });
  assert.equal(x?.name, "xsel");
  // WSL with nothing found (the lookup is injected, so the usual clip.exe folder is not tried).
  assert.equal(clipboardFor("linux", {}, fakeRunner().run, { which: fakeWhich().which, wsl: true }), null);
});

test("WSL is detected from WSL_DISTRO_NAME or WSL_INTEROP", () => {
  for (const env of [{ WSL_DISTRO_NAME: "SyntheticLinux" }, { WSL_INTEROP: "/run/WSL/1_interop" }]) {
    const clip = clipboardFor("linux", env, fakeRunner().run, { which: fakeWhich("clip.exe").which });
    assert.equal(clip?.name, "clip.exe", JSON.stringify(env));
  }
});

test("win32: clip.exe with UTF-16 and a byte order mark on stdin; null when it is not found", async () => {
  const f = fakeRunner();
  // No clip.exe in System32 (as on this host): PATH is asked.
  const clip = clipboardFor("win32", {}, f.run, { which: fakeWhich("clip.exe").which, exists: () => false });
  assert.ok(clip);
  assert.equal(clip.name, "clip.exe");
  assert.equal((await clip.copy(TEXT)).ok, true);
  assert.equal(f.calls[0].cmd, "/synthetic/bin/clip.exe");
  assert.deepEqual(f.calls[0].args, []);
  assert.equal(f.calls[0].input.subarray(2).toString("utf16le"), TEXT);
  assertTextNotInArgv(f.calls[0]);
  assert.equal(clipboardFor("win32", {}, fakeRunner().run, { which: fakeWhich().which, exists: () => false }), null);
});

test("win32: the System32 clip.exe by its full path comes before anything on PATH, and a SystemRoot that is not a full drive path is not used", async () => {
  const seen: string[] = [];
  const exists = (file: string): boolean => (seen.push(file), file === "D:\\WINNT\\System32\\clip.exe" || file === "C:\\Windows\\System32\\clip.exe");
  const w = fakeWhich("clip.exe");
  const f = fakeRunner();
  const clip = clipboardFor("win32", { SystemRoot: "D:\\WINNT", PATH: ".;C:\\synthetic\\bin" }, f.run, { which: w.which, exists });
  assert.ok(clip);
  assert.equal((await clip.copy(TEXT)).ok, true);
  assert.equal(f.calls[0].cmd, "D:\\WINNT\\System32\\clip.exe");
  assert.deepEqual(w.asked, [], "PATH is not asked when System32 has clip.exe");
  // A SystemRoot an agent could set to a folder it controls, given as a relative path: C:\Windows is used instead.
  const g = fakeRunner();
  const fallback = clipboardFor("win32", { SystemRoot: ".\\planted" }, g.run, { which: fakeWhich("clip.exe").which, exists });
  await fallback!.copy("x");
  assert.equal(g.calls[0].cmd, "C:\\Windows\\System32\\clip.exe");
});

test("pathLookup searches only full folder paths: an empty, . or relative PATH entry never finds a program planted in the current folder", { skip: process.platform === "win32" ? "POSIX file modes" : false }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clip-")));
  const before = process.cwd();
  t.after(() => {
    process.chdir(before);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Synthetic stand-ins, planted where a command runs (the current folder) and in a relative "bin": never run, only looked up.
  fs.mkdirSync(path.join(root, "bin"));
  for (const f of ["xclip", "clip.exe", path.join("bin", "xclip"), path.join("bin", "clip.exe")]) fs.writeFileSync(path.join(root, f), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.chdir(root);
  assert.equal(pathLookup("linux", { PATH: ".:bin::" })("xclip"), null);
  assert.equal(pathLookup("win32", { PATH: ".;bin;;\"bin\"", PATHEXT: ".EXE" })("clip"), null);
  assert.equal(pathLookup("win32", { PATH: ".;bin" })("clip.exe"), null);
  // The same program in a full folder path is found.
  assert.equal(pathLookup("linux", { PATH: `.:${root}` })("xclip"), path.join(root, "xclip"));
});

test("no clipboard: null on darwin without pbcopy and on other systems; the hint says what to install", () => {
  assert.equal(clipboardFor("darwin", {}, fakeRunner().run, { which: fakeWhich().which }), null);
  assert.equal(clipboardFor("freebsd", {}, fakeRunner().run, { which: fakeWhich("xclip").which }), null);
  assert.match(clipboardHint("linux"), /^No clipboard tool found\. Install wl-clipboard or xclip \(or xsel\), or leave out --copy\.$/);
  assert.match(clipboardHint("darwin"), /pbcopy/);
  assert.match(clipboardHint("win32"), /clip\.exe/);
  assert.match(clipboardHint("aix"), /not supported/);
  for (const p of ["linux", "darwin", "win32", "aix"]) assert.doesNotMatch(clipboardHint(p), /[\u2013\u2014]/);
});

test("a failed copy says why: an exit code, or a program that could not start", async () => {
  const bad = clipboardFor("linux", {}, fakeRunner(1).run, { which: fakeWhich("xclip").which, wsl: false });
  assert.deepEqual(await bad!.copy(TEXT), { ok: false, note: "xclip exited with code 1" });
  const gone = clipboardFor("linux", {}, fakeRunner(null, "spawn /synthetic/bin/xclip ENOENT").run, { which: fakeWhich("xclip").which, wsl: false });
  assert.deepEqual(await gone!.copy(TEXT), { ok: false, note: "xclip could not copy (spawn /synthetic/bin/xclip ENOENT)" });
});

test("pathLookup finds a runnable file on PATH in order and skips folders and files that are not runnable", { skip: process.platform === "win32" ? "POSIX file modes" : false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clip-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [a, b] = [path.join(root, "a"), path.join(root, "b")];
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  // Synthetic stand-ins: never run, only looked up.
  fs.writeFileSync(path.join(a, "xclip"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  fs.writeFileSync(path.join(b, "xclip"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.join(a, "xsel"));
  const which = pathLookup("linux", { PATH: `${a}:${b}` });
  assert.equal(which("xclip"), path.join(b, "xclip"), "the file that is not executable is skipped");
  assert.equal(which("xsel"), null, "a folder is not a program");
  assert.equal(which("wl-copy"), null);
  assert.equal(pathLookup("linux", {})("xclip"), null, "no PATH: nothing found");
});

test("the real runner writes the text to stdin, sets the extra variables and reports the exit code (Node stands in for the program)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clip-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, "seen.json");
  const run = realCopyRunner(mcChildEnv({ ...process.env }));
  const script = `
    const chunks = [];
    process.stdin.on("data", (d) => chunks.push(d));
    process.stdin.on("end", () => {
      require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ text: Buffer.concat(chunks).toString("utf8"), argv: process.argv, lc: process.env.LC_CTYPE }));
      process.exit(Number(process.argv[2]));
    });`;
  const ok = await run(process.execPath, ["-e", script, out, "0"], Buffer.from(TEXT, "utf8"), { LC_CTYPE: "UTF-8" });
  assert.deepEqual(ok, { code: 0 });
  const seen = JSON.parse(fs.readFileSync(out, "utf8")) as { text: string; argv: string[]; lc: string };
  assert.equal(seen.text, TEXT);
  assert.equal(seen.lc, "UTF-8");
  for (const a of seen.argv) assert.ok(!a.includes("Align handoff"), "the text is not in the program's arguments");
  const three = await run(process.execPath, ["-e", script, out, "3"], Buffer.from("x"), {});
  assert.deepEqual(three, { code: 3 });
  const missing = await run(path.join(root, "no-such-clipboard-program"), [], Buffer.from("x"), {});
  assert.equal(missing.code, null);
  assert.match(String(missing.error), /ENOENT/);
  assert.equal(COPY_TIMEOUT_MS, 10_000);
  assertNoShimRun();
});

test("the real runner stops a program that never exits once its timeout passes, and says so (Node stands in for the program)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clip-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pidFile = path.join(root, "pid");
  // Writes its pid, then waits forever (it ends itself after 20 s, so a failed kill never leaves it behind).
  const script = `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000); setTimeout(() => process.exit(7), 20000);`;
  const run = realCopyRunner(mcChildEnv({ ...process.env }), 2000);
  const started = Date.now();
  const r = await Promise.race([
    run(process.execPath, ["-e", script, pidFile], Buffer.from("x"), {}),
    new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 10_000).unref()),
  ]);
  assert.deepEqual(r, { code: null, error: "it did not finish within 2 seconds" });
  assert.ok(Date.now() - started >= 1900, "not before the timeout");
  // On a very loaded machine Node may not have started the script within 2 s; then there is no pid to check.
  if (!fs.existsSync(pidFile)) return t.diagnostic("the stand-in had not started before the timeout; kill not checked");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const end = Date.now() + 5000; alive() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(), false, "the program was killed");
  assertNoShimRun();
});
