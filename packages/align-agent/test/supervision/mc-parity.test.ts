// Cross-OS parity: the browser opener (platform/opener.ts) for darwin, linux, WSL and win32, the win32 disk root
// (platform/os.ts), and (PR 6 chunk 2) platformPorts (platform/index.ts) for darwin, linux and win32 with the archive
// argv per OS (platform/archive.ts). The opener opens only a launch file align-d wrote (DECISIONS-RUN2 D43), so every
// program it runs gets that file's path and never the link or its code. Every program run, PATH lookup and file read
// goes through a recording fake; no browser opens and no real program starts (every child_process starter is replaced
// by one that records and throws). All URLs, ports, codes, users, distros, folders and payloads in this file are
// SYNTHETIC.
import "./mc-support/no-network.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { archivePortFor, fileSha256, verifyArchive, type ArchiveFs } from "../../src/supervision/platform/archive.ts";
import type { ExecOpts, ExecResult } from "../../src/supervision/platform/exec.ts";
import { platformPorts } from "../../src/supervision/platform/index.ts";
import { PIPE_PREFIX } from "../../src/supervision/platform/ipc.ts";
import { isLaunchFilePath, NOT_A_LAUNCH_FILE_TEXT, openerFor } from "../../src/supervision/platform/opener.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";
import type { RunSync } from "../../src/supervision/platform/perms.ts";
import type { ServiceSpec } from "../../src/supervision/install/service.ts";
import { tmpDir } from "./helpers.ts";

const CODE = "0123456789abcdef0123456789abcdef";
/** A launch file's name is random and unrelated to the code inside it. */
const NAME = "launch-fedcba9876543210fedcba9876543210.html";
const POSIX_HOME = "/home/sampleuser/.align-local";
const WIN_HOME = "C:\\Users\\sampleuser\\.align-local";
const POSIX_FILE = `${POSIX_HOME}/ui-launch/${NAME}`;
const WIN_FILE = `${WIN_HOME}\\ui-launch\\${NAME}`;
const fileFor = (platform: NodeJS.Platform): string => (platform === "win32" ? WIN_FILE : POSIX_FILE);
/** The link inside a launch file: never handed to the opener. */
const LINK = `http://127.0.0.1:43210/ui#c=${CODE}`;
const REFUSED_TEXT = /^Align opens only its own Mission Control launch file, in the ui-launch folder of its home\.$/;
/** What open() throws for anything but a launch file (assert.rejects matches a regular expression against "Error: ..."). */
const REFUSED = { message: NOT_A_LAUNCH_FILE_TEXT };
const LINUX_RELEASE = "6.8.0-synthetic-generic\n";
const WSL_RELEASE = "5.15.153.1-microsoft-standard-WSL2\n";

interface Fakes {
  runs: [string, string[]][];
  whichCalls: string[];
  reads: string[];
}

/** An opener whose run records argv (and can reject), whose which finds only the given programs, and whose readFile serves osrelease. */
function opener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, o: { found?: string[]; osrelease?: string | null; reject?: Error; readThrows?: Error; whichThrows?: Error; home?: string } = {}) {
  const fakes: Fakes = { runs: [], whichCalls: [], reads: [] };
  const port = openerFor({
    platform,
    env,
    ...(o.home !== undefined ? { home: o.home } : {}),
    run: async (cmd, args) => {
      fakes.runs.push([cmd, [...args]]);
      if (o.reject) throw o.reject;
    },
    which: (cmd) => {
      fakes.whichCalls.push(cmd);
      if (o.whichThrows) throw o.whichThrows;
      return (o.found ?? []).includes(cmd) ? `/synthetic/bin/${cmd}` : null;
    },
    readFile: (f) => {
      fakes.reads.push(f);
      if (f !== "/proc/sys/kernel/osrelease") throw new Error(`unexpected read in a test: ${f}`);
      if (o.readThrows) throw o.readThrows;
      return o.osrelease === undefined ? LINUX_RELEASE : o.osrelease;
    },
  });
  return { port, fakes };
}

test("darwin opens the launch file with open, and never reads /proc or looks on PATH", async () => {
  const { port, fakes } = opener("darwin", { WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"], osrelease: WSL_RELEASE });
  assert.equal(await port.open(POSIX_FILE), "opened");
  assert.deepEqual(fakes.runs, [["open", [POSIX_FILE]]]);
  assert.equal(port.reason, null);
  assert.deepEqual(fakes.reads, []);
  assert.deepEqual(fakes.whichCalls, []);
});

test("win32 opens the launch file with rundll32 url.dll,FileProtocolHandler, and never reads /proc or looks on PATH", async () => {
  const { port, fakes } = opener("win32", { USERNAME: "sampleuser", WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"], osrelease: WSL_RELEASE });
  assert.equal(await port.open(WIN_FILE), "opened");
  assert.deepEqual(fakes.runs, [["rundll32.exe", ["url.dll,FileProtocolHandler", WIN_FILE]]]);
  assert.equal(port.reason, null);
  assert.deepEqual(fakes.reads, []);
  assert.deepEqual(fakes.whichCalls, []);
});

test("D43: no program the opener runs gets the launch code, on any OS and branch: only the launch file's path", async () => {
  const branches: [NodeJS.Platform, NodeJS.ProcessEnv, string | null][] = [
    ["darwin", {}, null], ["win32", {}, null], ["linux", { DISPLAY: ":0" }, LINUX_RELEASE], ["linux", { WSL_DISTRO_NAME: "SyntheticDistro" }, null],
  ];
  for (const [platform, env, osrelease] of branches) {
    const { port, fakes } = opener(platform, env, { found: ["wslview"], osrelease });
    assert.equal(await port.open(fileFor(platform)), "opened", platform);
    assert.equal(fakes.runs.length, 1);
    const argv = fakes.runs[0][1].join(" ");
    assert.equal(argv.includes(CODE), false, `${platform}: ${argv}`);
    assert.doesNotMatch(argv, /127\.0\.0\.1|#c=|https?:/, platform);
    assert.equal(fakes.runs[0][1].at(-1), fileFor(platform));
  }
});

test("a kernel release that cannot be read counts as not WSL, and a PATH lookup that throws counts as not found", async () => {
  const denied = Object.assign(new Error("synthetic: permission denied"), { code: "EACCES" });
  const linux = opener("linux", { DISPLAY: ":0" }, { found: ["wslview"], readThrows: denied });
  assert.equal(await linux.port.open(POSIX_FILE), "opened");
  assert.deepEqual(linux.fakes.reads, ["/proc/sys/kernel/osrelease"]);
  assert.deepEqual(linux.fakes.runs, [["xdg-open", [POSIX_FILE]]]);

  const headless = opener("linux", {}, { readThrows: denied });
  assert.equal(await headless.port.open(POSIX_FILE), "printed");
  assert.deepEqual(headless.fakes.runs, []);

  const wsl = opener("linux", { WSL_DISTRO_NAME: "SyntheticDistro" }, { whichThrows: denied });
  assert.equal(await wsl.port.open(POSIX_FILE), "printed");
  assert.deepEqual(wsl.fakes.whichCalls, ["wslview"]);
  assert.deepEqual(wsl.fakes.runs, []);
  assert.equal(wsl.port.reason, WSL_NO_WSLVIEW_REASON);
});

test("linux with DISPLAY or WAYLAND_DISPLAY opens the launch file with xdg-open", async () => {
  for (const env of [{ DISPLAY: ":0" }, { WAYLAND_DISPLAY: "wayland-0" }, { DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-1" }]) {
    const { port, fakes } = opener("linux", env);
    assert.equal(await port.open(POSIX_FILE), "opened", JSON.stringify(env));
    assert.deepEqual(fakes.runs, [["xdg-open", [POSIX_FILE]]]);
    assert.equal(port.reason, null);
  }
});

const NO_DISPLAY_REASON = "No graphical display was found, so the link was printed instead of opened.";
const WSL_NO_WSLVIEW_REASON = "This is WSL and wslview was not found, so the link was printed instead of opened. Install wslu to open it from WSL.";

test("linux with no display prints the link and runs nothing", async () => {
  for (const env of [{}, { DISPLAY: "" }, { WAYLAND_DISPLAY: "" }]) {
    const { port, fakes } = opener("linux", env);
    assert.equal(await port.open(POSIX_FILE), "printed", JSON.stringify(env));
    assert.deepEqual(fakes.runs, []);
    assert.equal(port.reason, NO_DISPLAY_REASON);
  }
});

test("WSL, found by WSL_DISTRO_NAME or by the kernel release, uses wslview when present, else prints the link and says to install wslu", async () => {
  const cases: { env: NodeJS.ProcessEnv; osrelease?: string | null }[] = [
    { env: { WSL_DISTRO_NAME: "SyntheticDistro" }, osrelease: null },
    { env: {}, osrelease: WSL_RELEASE },
    { env: {}, osrelease: "4.4.0-19041-Microsoft\n" },
    // WSLg sets DISPLAY too; the Windows browser is still the right one.
    { env: { WSL_DISTRO_NAME: "SyntheticDistro", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" } },
    // WSLg's DISPLAY without WSL_DISTRO_NAME (env -i, some sudo or systemd-run shells): only the kernel release tells.
    { env: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }, osrelease: WSL_RELEASE },
    { env: { DISPLAY: ":0" }, osrelease: WSL_RELEASE },
  ];
  for (const c of cases) {
    const byRelease = !c.env.WSL_DISTRO_NAME;
    const found = opener("linux", c.env, { found: ["wslview"], osrelease: c.osrelease });
    assert.equal(await found.port.open(POSIX_FILE), "opened", JSON.stringify(c));
    assert.deepEqual(found.fakes.runs, [["wslview", [POSIX_FILE]]], JSON.stringify(c));
    assert.deepEqual(found.fakes.whichCalls, ["wslview"]);
    assert.deepEqual(found.fakes.reads, byRelease ? ["/proc/sys/kernel/osrelease"] : [], JSON.stringify(c));

    // Without wslview nothing runs: cmd.exe would read the path as a command line of its own.
    const missing = opener("linux", c.env, { found: [], osrelease: c.osrelease });
    assert.equal(await missing.port.open(POSIX_FILE), "printed", JSON.stringify(c));
    assert.deepEqual(missing.fakes.runs, [], JSON.stringify(c));
    assert.equal(missing.port.reason, WSL_NO_WSLVIEW_REASON);
  }
  const byName = opener("linux", { WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"] });
  await byName.port.open(POSIX_FILE);
  assert.deepEqual(byName.fakes.reads, [], "WSL_DISTRO_NAME alone is enough; the kernel release is not read");
});

test("a plain linux kernel release is not WSL", async () => {
  const { port, fakes } = opener("linux", { DISPLAY: ":0" }, { found: ["wslview"], osrelease: LINUX_RELEASE });
  assert.equal(await port.open(POSIX_FILE), "opened");
  assert.deepEqual(fakes.runs, [["xdg-open", [POSIX_FILE]]]);
  assert.deepEqual(fakes.whichCalls, []);
});

const SSH_REASON =
  "This is an SSH session, so the link was printed instead of opened. It works only in a browser on the computer Align runs on, or through a forwarded port.";

test("SSH_CONNECTION, SSH_TTY and ALIGN_NO_BROWSER each print the link with a reason, on every OS", async () => {
  // Each reason is pinned whole. The SSH one matters most: the person reads it on their own computer, where the
  // loopback link does not work.
  const envs: [NodeJS.ProcessEnv, string][] = [
    [{ SSH_CONNECTION: "192.0.2.10 50000 192.0.2.20 22" }, SSH_REASON],
    [{ SSH_TTY: "/dev/pts/3" }, SSH_REASON],
    [{ ALIGN_NO_BROWSER: "1" }, "ALIGN_NO_BROWSER is set, so the link was printed instead of opened."],
  ];
  for (const platform of ["darwin", "linux", "win32"] as const) {
    for (const [env, reason] of envs) {
      const { port, fakes } = opener(platform, { ...env, DISPLAY: ":0", WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"] });
      assert.equal(await port.open(fileFor(platform)), "printed", `${platform} ${JSON.stringify(env)}`);
      assert.deepEqual(fakes.runs, []);
      assert.equal(port.reason, reason);
    }
  }
});

test("win32 reads the environment without regard to case, for ALIGN_NO_BROWSER and both SSH variables", async () => {
  // A copied environment ({ ...process.env }) loses Windows' case-blind lookup, so the opener does its own.
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ align_no_browser: "1" }, "ALIGN_NO_BROWSER is set, so the link was printed instead of opened."],
    [{ ssh_connection: "192.0.2.10 50000 192.0.2.20 22" }, SSH_REASON],
    [{ Ssh_Connection: "192.0.2.10 50000 192.0.2.20 22" }, SSH_REASON],
    [{ Ssh_Tty: "/dev/pts/3" }, SSH_REASON],
    [{ ssh_tty: "/dev/pts/3" }, SSH_REASON],
  ];
  for (const [env, reason] of cases) {
    const { port, fakes } = opener("win32", env);
    assert.equal(await port.open(WIN_FILE), "printed", JSON.stringify(env));
    assert.deepEqual(fakes.runs, [], JSON.stringify(env));
    assert.equal(port.reason, reason, JSON.stringify(env));
    const posix = opener("linux", { ...env, DISPLAY: ":0" });
    assert.equal(await posix.port.open(POSIX_FILE), "opened", `POSIX variable names keep their case: ${JSON.stringify(env)}`);
    assert.deepEqual(posix.fakes.runs, [["xdg-open", [POSIX_FILE]]]);
  }
});

test("anything but a launch file path in this OS's form throws before a program runs: the link itself, other files, other folders, odd paths", async () => {
  const posixBad = [
    LINK,
    `file://${POSIX_FILE}`,
    `${POSIX_HOME}/ui-launch/launch-${CODE}.htm`,
    `${POSIX_HOME}/ui-launch/launch-${CODE.toUpperCase()}.html`,
    `${POSIX_HOME}/ui-launch/launch-${CODE.slice(1)}.html`,
    `${POSIX_HOME}/ui-launch/launch-${CODE}0.html`,
    `${POSIX_HOME}/ui-launch/other.html`,
    `${POSIX_HOME}/ui-launch/`,
    `${POSIX_HOME}/other/${NAME}`,
    `${POSIX_HOME}/ui-launch/../ui-launch/${NAME}`,
    `${POSIX_HOME}/./ui-launch/${NAME}`,
    `${POSIX_HOME}//ui-launch/${NAME}`,
    `${POSIX_HOME}/ui-launch/${NAME}/`,
    `home/sampleuser/.align-local/ui-launch/${NAME}`,
    `ui-launch/${NAME}`,
    `-/ui-launch/${NAME}`,
    `${POSIX_FILE}\n`,
    ` ${POSIX_FILE}`,
    `${POSIX_HOME}/ui\u202e-launch/${NAME}`,
    `${POSIX_HOME}/ui-launch\u0000/${NAME}`,
    `/${"x".repeat(4100)}/ui-launch/${NAME}`,
    WIN_FILE,
    "",
  ];
  const winBad = [
    LINK,
    POSIX_FILE,
    `\\\\server\\share\\ui-launch\\${NAME}`,
    `\\\\?\\C:\\Users\\sampleuser\\.align-local\\ui-launch\\${NAME}`,
    `\\\\.\\C:\\Users\\sampleuser\\.align-local\\ui-launch\\${NAME}`,
    `C:ui-launch\\${NAME}`,
    `C:\\Users\\sampleuser\\.align-local\\ui-launch\\..\\ui-launch\\${NAME}`,
    `C:\\Users\\sampleuser\\.align-local\\other\\${NAME}`,
    `C:\\Users\\sampleuser\\.align-local\\ui-launch\\launch-${CODE}.html & calc.exe`,
    `${WIN_FILE}\r\n`,
    "",
  ];
  // Every branch of the opener, including the ones that only print the link: a bad path must throw before any of
  // them, so it is never run and never printed back to the person.
  const branches: { env: NodeJS.ProcessEnv; osrelease: string }[] = [
    { env: { DISPLAY: ":0" }, osrelease: WSL_RELEASE },
    { env: { DISPLAY: ":0" }, osrelease: LINUX_RELEASE },
    { env: {}, osrelease: LINUX_RELEASE },
    { env: { ALIGN_NO_BROWSER: "1", DISPLAY: ":0" }, osrelease: LINUX_RELEASE },
    { env: { SSH_CONNECTION: "192.0.2.10 50000 192.0.2.20 22", DISPLAY: ":0" }, osrelease: LINUX_RELEASE },
    { env: { SSH_TTY: "/dev/pts/3", DISPLAY: ":0" }, osrelease: LINUX_RELEASE },
  ];
  for (const platform of ["darwin", "linux", "win32"] as const) {
    for (const branch of branches) {
      for (const file of platform === "win32" ? winBad : posixBad) {
        const label = `${platform} ${JSON.stringify(branch.env)} ${JSON.stringify(file.slice(0, 120))}`;
        const { port, fakes } = opener(platform, branch.env, { found: ["wslview"], osrelease: branch.osrelease });
        await assert.rejects(port.open(file), REFUSED, label);
        assert.deepEqual(fakes.runs, [], label);
        assert.equal(port.reason, null, label);
      }
    }
  }
  assert.match(NOT_A_LAUNCH_FILE_TEXT, REFUSED_TEXT);
  const { port } = opener("darwin", {});
  await assert.rejects(port.open(undefined as unknown as string), REFUSED);
  for (const ok of [`/ui-launch/${NAME}`, `/tmp/align-mc-x/sup/ui-launch/${NAME}`]) {
    assert.equal(await opener("darwin", {}).port.open(ok), "opened", ok);
  }
});

test("with the supervision home named, only a launch file directly in <home>/ui-launch opens (without case on win32)", async () => {
  const mac = opener("darwin", {}, { home: POSIX_HOME });
  assert.equal(await mac.port.open(POSIX_FILE), "opened");
  await assert.rejects(opener("darwin", {}, { home: "/home/sampleuser/.align" }).port.open(POSIX_FILE), REFUSED);
  await assert.rejects(opener("darwin", {}, { home: POSIX_HOME.toUpperCase() }).port.open(POSIX_FILE), REFUSED, "POSIX paths keep their case");
  // The home is resolved: a trailing separator names the same folder.
  assert.equal(await opener("darwin", {}, { home: `${POSIX_HOME}/` }).port.open(POSIX_FILE), "opened");

  const win = opener("win32", {}, { home: WIN_HOME });
  assert.equal(await win.port.open(WIN_FILE), "opened");
  assert.equal(await opener("win32", {}, { home: WIN_HOME.toUpperCase() }).port.open(WIN_FILE), "opened", "Windows folders ignore case");
  await assert.rejects(opener("win32", {}, { home: "D:\\Users\\sampleuser\\.align-local" }).port.open(WIN_FILE), REFUSED);

  assert.equal(isLaunchFilePath(POSIX_FILE, "linux", POSIX_HOME), true);
  assert.equal(isLaunchFilePath(POSIX_FILE, "linux"), true, "no home: the path's own shape only");
  assert.equal(isLaunchFilePath(POSIX_FILE, "linux", ""), false);
  assert.equal(isLaunchFilePath(42, "linux"), false);
});

test("a run that rejects is passed on to the caller", async () => {
  const failure = Object.assign(new Error("spawn xdg-open ENOENT (synthetic)"), { code: "ENOENT" });
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const { port, fakes } = opener(platform, { DISPLAY: ":0" }, { reject: failure });
    await assert.rejects(port.open(fileFor(platform)), (err) => err === failure);
    assert.equal(fakes.runs.length, 1);
    assert.equal(port.reason, null);
  }
});

test("reason goes back to null after a later open, whether it opens, its run rejects or the path is refused", async () => {
  const env: NodeJS.ProcessEnv = {};
  const { port } = opener("linux", env);
  assert.equal(await port.open(POSIX_FILE), "printed");
  assert.ok(port.reason);
  env.DISPLAY = ":0";
  assert.equal(await port.open(POSIX_FILE), "opened");
  assert.equal(port.reason, null);

  // The same opener used twice (the TUI "o" key): a printed open, then one whose program fails.
  const failure = Object.assign(new Error("spawn xdg-open ENOENT (synthetic)"), { code: "ENOENT" });
  const failingEnv: NodeJS.ProcessEnv = {};
  const failing = opener("linux", failingEnv, { reject: failure });
  assert.equal(await failing.port.open(POSIX_FILE), "printed");
  assert.equal(failing.port.reason, NO_DISPLAY_REASON);
  failingEnv.DISPLAY = ":0";
  await assert.rejects(failing.port.open(POSIX_FILE), (err) => err === failure);
  assert.equal(failing.port.reason, null, "a rejected open leaves no reason from the open before it");

  // A printed open, then a path that is refused.
  delete failingEnv.DISPLAY;
  assert.equal(await failing.port.open(POSIX_FILE), "printed");
  assert.ok(failing.port.reason);
  await assert.rejects(failing.port.open(""), REFUSED);
  assert.equal(failing.port.reason, null, "a refused path leaves no reason from the open before it");
});

test("win32 disk root is the drive root of the home folder", () => {
  const home = "C:\\Users\\sampleuser";
  const adapter = platformAdapter({
    platform: "win32",
    homedir: () => home,
    tmpdir: () => "C:\\Users\\sampleuser\\AppData\\Local\\Temp",
    env: {},
    realpath: (p) => p,
    statfs: () => {
      throw new Error("a test called statfs without a fake");
    },
  });
  assert.equal(adapter.diskRoot(home), path.win32.parse(home).root);
  assert.equal(adapter.diskRoot(home), "C:\\");
  assert.equal(adapter.diskRoot(), "C:\\");
});

// ---- platformPorts (pr6.md 8.10) -------------------------------------------------------------------------------------

const STARTERS = ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync", "fork"] as const;

/**
 * Replaces every child_process starter with one that records its name and throws, for the length of fn. The named
 * ESM exports are synced too (syncBuiltinESMExports), so a module that imported { execFileSync } sees the stand-in.
 * This is the module mock pr6.md 8.10 asks for, done with mock.method because node:test's mock.module needs a flag
 * the npm test scripts do not pass.
 */
async function withoutSubprocesses(t: test.TestContext, fn: () => Promise<void>): Promise<string[]> {
  const started: string[] = [];
  const mocks = STARTERS.map((name) => t.mock.method(childProcess, name, (() => {
    started.push(name);
    throw new Error(`a test must not start a program (${name})`);
  }) as never));
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
  return started;
}

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false, overflow: false });
const notFound: ExecResult = { code: 127, stdout: "", stderr: "spawn zstd ENOENT", timedOut: false, overflow: false };

/** A recording ExecPort: answers zstd --version as told and every tar or zstd run with exit 0. */
function fakeExec(zstd: boolean) {
  const calls: { file: string; args: string[]; opts: ExecOpts }[] = [];
  const exec = async (file: string, args: string[], opts: ExecOpts): Promise<ExecResult> => {
    calls.push({ file, args: [...args], opts });
    if (args[0] === "--version") return zstd ? ok("*** zstd command line interface ***") : notFound;
    if (/(^|[\\/])(tar|tar\.exe|zstd)$/.test(file)) return ok();
    throw new Error(`unexpected program in a test: ${file}`);
  };
  return Object.assign(exec, { calls });
}

/** Output-file operations that touch nothing: no file exists before, removals are recorded, the digest is fixed. */
function fakeArchiveFs(existing: string[] = []): ArchiveFs & { removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    exists: (p) => existing.includes(p),
    remove: (p) => void removed.push(p),
    digest: async () => ({ sha256: "ab".repeat(32), bytes: 4096 }),
  };
}

const HOMES: Record<string, string> = { darwin: "/Users/sampleuser", linux: "/home/sampleuser", win32: "C:\\Users\\sampleuser" };

test("platformPorts returns every port for darwin, linux and win32, and each main method runs against fakes without starting a program", async (t) => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const win = platform === "win32";
    const userHome = HOMES[platform];
    const env: NodeJS.ProcessEnv = win
      ? { USERNAME: "sampleuser", USERDOMAIN: "SYNTH", SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\sampleuser\\AppData\\Local", USERPROFILE: userHome }
      : { DISPLAY: ":0", PATH: "/usr/bin:/bin", HOME: userHome };
    const runs: [string, string[]][] = [];
    const runSync: RunSync = (cmd, args) => {
      runs.push([cmd, [...args]]);
      if (cmd === "icacls" && args.length === 3 && args[1] === "/T" && args[2] === "/L") {
        const pad = " ".repeat(String(args[0]).length + 1);
        return [`${args[0]} SYNTH\\sampleuser:(OI)(CI)(F)`, `${pad}NT AUTHORITY\\SYSTEM:(OI)(CI)(F)`, "", "Successfully processed 1 files; Failed processing 0 files", ""].join("\r\n");
      }
      if (["icacls", "schtasks", "launchctl", "systemctl"].includes(cmd)) return "";
      throw new Error(`unexpected program in a test: ${cmd}`);
    };
    const exec = fakeExec(platform === "darwin");
    const opened: [string, string[]][] = [];
    const notified: [string, string[]][] = [];
    const ports = platformPorts(platform, {
      env,
      runSync,
      exec,
      archiveFs: fakeArchiveFs(),
      opener: { run: async (cmd, args) => void opened.push([cmd, [...args]]), which: () => null, readFile: () => "6.8.0-synthetic-generic\n" },
      notify: { run: async (file, args) => (notified.push([file, [...args]]), { code: 0, error: null }), findOnPath: () => "/usr/bin/notify-send" },
      os: {
        homedir: () => userHome,
        tmpdir: () => (win ? "C:\\Users\\sampleuser\\AppData\\Local\\Temp" : "/tmp"),
        realpath: (p) => p,
        statfs: () => ({ bsize: 4096, blocks: 1_000_000, bavail: 400_000 }),
      },
    });
    assert.deepEqual(Object.keys(ports).sort(), ["archive", "disk", "ipc", "notify", "opener", "perms", "platform", "service", "tempDirs"], platform);

    const started = await withoutSubprocesses(t, async () => {
      // ipc: the endpoint for a home, the salt, the endpoint after it, and a probe that finds nothing.
      const home = tmpDir("align-mc-parity-");
      const before = ports.ipc.endpoint(home);
      assert.equal(before, win ? PIPE_PREFIX + "unset" : path.join(home, "supervise" + ".sock"), platform);
      const salt = ports.ipc.ensureSalt(home);
      assert.match(salt, /^[a-f0-9]{64}$/);
      const after = ports.ipc.endpoint(home);
      if (win) {
        assert.match(after, /^\\\\\.\\pipe\\align-supervise-[a-f0-9]{16}$/);
        assert.equal(ports.ipc.isPrivate(after), true);
        assert.equal(await ports.ipc.probe(before, 200), "absent", "the unset name is never connected to");
      } else {
        assert.equal(after, before, "the salt does not change a socket path");
        assert.equal(ports.ipc.isPrivate(after), false, "no socket there yet");
        assert.equal(await ports.ipc.probe(after, 200), "absent");
      }

      // perms: the whole-home ACL (icacls on win32 through the fake run; a no-op elsewhere).
      const supHome = win ? "C:\\Users\\sampleuser\\.align-local" : home;
      assert.deepEqual(ports.perms.secureHomeAcl(supHome), { ok: true, message: null }, platform);

      // service: where its file goes, its bytes, and the load argv.
      const spec: ServiceSpec = {
        node: win ? "C:\\Program Files\\nodejs\\node.exe" : "/opt/synthetic/bin/node",
        daemon: win ? `${supHome}\\unified-runtime\\cli.js` : path.join(home, "unified-runtime", "cli.js"),
        commandArgs: ["supervise", "up", "--home", supHome], alignHome: supHome, port: 0, home: userHome, path: env.PATH ?? "C:\\Windows\\System32",
        log: win ? `${supHome}\\supervise.log` : path.join(home, "supervise.log"),
      };
      const file = ports.service.file(win ? supHome : userHome, "align-supervise")!;
      assert.ok(file, platform);
      const bytes = ports.service.render(spec);
      assert.ok(bytes.length > 100);
      ports.service.load("align-supervise", file, spec);

      // opener, notify.
      assert.equal(await ports.opener.open(fileFor(platform)), "opened");
      assert.deepEqual(opened.at(-1)?.[1].at(-1), fileFor(platform), "the launch file's path, never the link");
      const shown = await ports.notify.show("Synthetic title", "Synthetic body", "low");
      assert.equal(shown.ok, true, `${platform}: ${shown.note}`);
      assert.equal(notified.length, 1);

      // disk and temp folders.
      assert.equal(ports.disk.root(userHome), win ? path.win32.parse(userHome).root : userHome);
      assert.ok(ports.disk.status(userHome), "statfs fake gives a status");
      assert.ok(ports.tempDirs.roots().length >= 1);

      // archive: argv per OS through the fake ExecPort.
      const folder = win ? "C:\\Users\\sampleuser\\src\\lane-a" : "/home/sampleuser/src/lane-a";
      const stem = win ? "C:\\Users\\sampleuser\\archive\\lane-a" : "/home/sampleuser/archive/lane-a";
      const made = await ports.archive.create(folder, stem);
      assert.equal(made.ok, true, JSON.stringify(made));
    });
    assert.deepEqual(started, [], `${platform}: no child_process starter was reached`);

    // What the fakes saw, per OS.
    if (platform === "darwin") {
      assert.deepEqual(runs.map(([c, a]) => `${c} ${a[0]}`), ["launchctl bootout", "launchctl bootstrap"]);
      assert.deepEqual(opened, [["open", [POSIX_FILE]]]);
      assert.equal(notified[0][0], "/usr/bin/osascript");
      assert.deepEqual(exec.calls.map((c) => [c.file, c.args]), [
        ["zstd", ["--version"]],
        ["tar", ["-cf", "/home/sampleuser/archive/lane-a.tar", "-C", "/home/sampleuser/src", "lane-a"]],
        ["zstd", ["-q", "--rm", "-o", "/home/sampleuser/archive/lane-a.tar.zst", "/home/sampleuser/archive/lane-a.tar"]],
      ]);
    } else if (platform === "linux") {
      assert.deepEqual(runs.map(([c, a]) => `${c} ${a.join(" ")}`), ["systemctl --user daemon-reload", "systemctl --user enable --now align-supervise.service"]);
      assert.deepEqual(opened, [["xdg-open", [POSIX_FILE]]]);
      assert.equal(notified[0][0], "/usr/bin/notify-send");
      assert.deepEqual(exec.calls.map((c) => [c.file, c.args]), [
        ["zstd", ["--version"]],
        ["tar", ["-czf", "/home/sampleuser/archive/lane-a.tar.gz", "-C", "/home/sampleuser/src", "lane-a"]],
      ]);
    } else {
      assert.deepEqual(runs.map(([c, a]) => `${c} ${a.join(" ")}`), [
        "icacls C:\\Users\\sampleuser\\.align-local /inheritance:r /grant:r SYNTH\\sampleuser:(OI)(CI)F /T /L /Q",
        "icacls C:\\Users\\sampleuser\\.align-local /T /L",
        // The task file path is joined with this machine's path module (a backslash on Windows itself).
        `schtasks /Create /TN align-supervise /XML ${path.join("C:\\Users\\sampleuser\\.align-local", "align-supervise.task.xml")} /F`,
        "schtasks /Run /TN align-supervise",
      ]);
      assert.deepEqual(opened, [["rundll32.exe", ["url.dll,FileProtocolHandler", WIN_FILE]]]);
      assert.match(notified[0][0], /^C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
      assert.deepEqual(exec.calls.map((c) => [c.file, c.args, c.opts.cwd]), [
        ["C:\\Windows\\System32\\tar.exe", ["-czf", "C:\\Users\\sampleuser\\archive\\lane-a.tar.gz", "-C", "C:\\Users\\sampleuser\\src", "lane-a"], "C:\\Windows\\System32"],
      ]);
    }
  }
});

test("the child_process stand-in used above does catch a start (control case)", async (t) => {
  // The env still goes through mcChildEnv, so if the stand-in ever failed, the start would run under the D39 guard.
  const started = await withoutSubprocesses(t, async () => {
    assert.throws(() => childProcess.spawnSync("synthetic-program", [], { env: mcChildEnv() }), /must not start a program/);
    const { execFileSync } = await import("node:child_process");
    assert.throws(() => execFileSync("synthetic-program", [], { env: mcChildEnv() }), /must not start a program/, "the named export is replaced too");
  });
  assert.deepEqual(started, ["spawnSync", "execFileSync"]);
});

test("archive: refusals, a folder name starting with '-', 'not installed', and cleanup of what a failed run left", async () => {
  const exec = fakeExec(false);
  const port = archivePortFor("linux", { exec, env: {}, fs: fakeArchiveFs() });
  assert.deepEqual(port.plan("/srv/x/-odd", "/srv/out/odd", false).steps[0].args, ["-czf", "/srv/out/odd.tar.gz", "-C", "/srv/x", "./-odd"]);
  assert.deepEqual(await port.create("relative/dir", "/srv/out/a"), { ok: false, error: "The folder and the archive path must be full paths." });
  assert.deepEqual(await port.create("/srv/x/repo", "/srv/x/repo/inside"), { ok: false, error: "The archive cannot be written inside the folder it packs." });
  assert.equal(exec.calls.length, 0, "a refusal runs nothing");
  const taken = archivePortFor("linux", { exec, env: {}, fs: fakeArchiveFs(["/srv/out/a.tar.gz"]) });
  assert.deepEqual(await taken.create("/srv/x/repo", "/srv/out/a"), { ok: false, error: "/srv/out/a.tar.gz already exists; Align does not overwrite it." });

  // zstd present but its run fails: both outputs are removed and the error names zstd.
  const files = fakeArchiveFs();
  const failing = archivePortFor("darwin", {
    env: {},
    fs: files,
    exec: async (file, args) => (args[0] === "--version" ? ok() : file === "zstd" ? { code: 1, stdout: "", stderr: "zstd: error 70 : Write error : No space left on device", timedOut: false, overflow: false } : ok()),
  });
  assert.deepEqual(await failing.create("/srv/x/repo", "/srv/out/b"), { ok: false, error: "zstd could not make the archive (exit 1: zstd: error 70 : Write error : No space left on device)." });
  assert.deepEqual(files.removed.sort(), ["/srv/out/b.tar", "/srv/out/b.tar.zst"]);

  // win32 without tar.exe.
  const noTar = archivePortFor("win32", { env: { SystemRoot: "C:\\Windows" }, fs: fakeArchiveFs(), exec: async () => ({ ...notFound, stderr: "spawn ENOENT" }) });
  assert.deepEqual(await noTar.create("C:\\src\\repo", "C:\\out\\repo"), { ok: false, error: "tar.exe was not found in the Windows System32 folder, so Align cannot make the archive." });
  assert.equal(archivePortFor("freebsd", { exec, env: {} }).tool, "none");
  assert.deepEqual(await archivePortFor("freebsd", { exec, env: {} }).create("/a", "/b"), { ok: false, error: "Align cannot make archives on freebsd." });
});

test("archive: fileSha256 and verifyArchive re-read the file and catch any change after it was written", async () => {
  const dir = tmpDir("align-mc-archive-");
  const file = path.join(dir, "synthetic.tar.gz");
  fs.writeFileSync(file, Buffer.alloc(200_000, 7));
  const first = await fileSha256(file);
  assert.equal(first.bytes, 200_000);
  assert.deepEqual(await verifyArchive(file, first.sha256), { ok: true, ...first });
  assert.deepEqual(await verifyArchive(file, first.sha256.toUpperCase()), { ok: true, ...first });
  fs.appendFileSync(file, "x");
  const changed = await verifyArchive(file, first.sha256);
  assert.equal(changed.ok, false);
  assert.match(changed.error ?? "", /changed after it was written/);
  assert.deepEqual(await verifyArchive(path.join(dir, "missing.tar.gz"), first.sha256), { ok: false, sha256: null, bytes: 0, error: "The archive could not be read again (ENOENT)." });
});

test("index.ts and archive.ts start no program at import and carry no em or en dashes", () => {
  for (const name of ["index.ts", "archive.ts"]) {
    const src = fs.readFileSync(new URL(`../../src/supervision/platform/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /[\u2013\u2014]/, name);
    assert.doesNotMatch(src, /child_process/, `${name} never starts a program itself`);
  }
});
