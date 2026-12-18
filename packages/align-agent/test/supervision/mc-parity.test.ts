// Cross-OS parity: the browser opener (platform/opener.ts) for darwin, linux, WSL and win32, and the win32 disk root
// (platform/os.ts). Every program run, PATH lookup and file read goes through a recording fake; no browser opens and
// no real program starts. All URLs, ports, codes, users, distros and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { openerFor } from "../../src/supervision/platform/opener.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";

const CODE = "0123456789abcdef0123456789abcdef";
const URL_OK = `http://127.0.0.1:43210/ui#c=${CODE}`;
const LINUX_RELEASE = "6.8.0-synthetic-generic\n";
const WSL_RELEASE = "5.15.153.1-microsoft-standard-WSL2\n";

interface Fakes {
  runs: [string, string[]][];
  whichCalls: string[];
  reads: string[];
}

/** An opener whose run records argv (and can reject), whose which finds only the given programs, and whose readFile serves osrelease. */
function opener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, o: { found?: string[]; osrelease?: string | null; reject?: Error; readThrows?: Error; whichThrows?: Error } = {}) {
  const fakes: Fakes = { runs: [], whichCalls: [], reads: [] };
  const port = openerFor({
    platform,
    env,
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

test("darwin opens the link with open, and never reads /proc or looks on PATH", async () => {
  const { port, fakes } = opener("darwin", { WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"], osrelease: WSL_RELEASE });
  assert.equal(await port.open(URL_OK), "opened");
  assert.deepEqual(fakes.runs, [["open", [URL_OK]]]);
  assert.equal(port.reason, null);
  assert.deepEqual(fakes.reads, []);
  assert.deepEqual(fakes.whichCalls, []);
});

test("win32 opens the link with rundll32 url.dll,FileProtocolHandler, and never reads /proc or looks on PATH", async () => {
  const { port, fakes } = opener("win32", { USERNAME: "sampleuser", WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"], osrelease: WSL_RELEASE });
  assert.equal(await port.open(URL_OK), "opened");
  assert.deepEqual(fakes.runs, [["rundll32.exe", ["url.dll,FileProtocolHandler", URL_OK]]]);
  assert.equal(port.reason, null);
  assert.deepEqual(fakes.reads, []);
  assert.deepEqual(fakes.whichCalls, []);
});

test("a kernel release that cannot be read counts as not WSL, and a PATH lookup that throws counts as not found", async () => {
  const denied = Object.assign(new Error("synthetic: permission denied"), { code: "EACCES" });
  const linux = opener("linux", { DISPLAY: ":0" }, { found: ["wslview"], readThrows: denied });
  assert.equal(await linux.port.open(URL_OK), "opened");
  assert.deepEqual(linux.fakes.reads, ["/proc/sys/kernel/osrelease"]);
  assert.deepEqual(linux.fakes.runs, [["xdg-open", [URL_OK]]]);

  const headless = opener("linux", {}, { readThrows: denied });
  assert.equal(await headless.port.open(URL_OK), "printed");
  assert.deepEqual(headless.fakes.runs, []);

  const wsl = opener("linux", { WSL_DISTRO_NAME: "SyntheticDistro" }, { whichThrows: denied });
  assert.equal(await wsl.port.open(URL_OK), "opened");
  assert.deepEqual(wsl.fakes.whichCalls, ["wslview"]);
  assert.deepEqual(wsl.fakes.runs, [["cmd.exe", ["/c", "start", "", URL_OK]]]);
});

test("linux with DISPLAY or WAYLAND_DISPLAY opens the link with xdg-open", async () => {
  for (const env of [{ DISPLAY: ":0" }, { WAYLAND_DISPLAY: "wayland-0" }, { DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-1" }]) {
    const { port, fakes } = opener("linux", env);
    assert.equal(await port.open(URL_OK), "opened", JSON.stringify(env));
    assert.deepEqual(fakes.runs, [["xdg-open", [URL_OK]]]);
    assert.equal(port.reason, null);
  }
});

const NO_DISPLAY_REASON = "No graphical display was found, so the link was printed instead of opened.";

test("linux with no display prints the link and runs nothing", async () => {
  for (const env of [{}, { DISPLAY: "" }, { WAYLAND_DISPLAY: "" }]) {
    const { port, fakes } = opener("linux", env);
    assert.equal(await port.open(URL_OK), "printed", JSON.stringify(env));
    assert.deepEqual(fakes.runs, []);
    assert.equal(port.reason, NO_DISPLAY_REASON);
  }
});

test("WSL, found by WSL_DISTRO_NAME or by the kernel release, uses wslview when present, else cmd.exe start", async () => {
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
    assert.equal(await found.port.open(URL_OK), "opened", JSON.stringify(c));
    assert.deepEqual(found.fakes.runs, [["wslview", [URL_OK]]], JSON.stringify(c));
    assert.deepEqual(found.fakes.whichCalls, ["wslview"]);
    assert.deepEqual(found.fakes.reads, byRelease ? ["/proc/sys/kernel/osrelease"] : [], JSON.stringify(c));

    const missing = opener("linux", c.env, { found: [], osrelease: c.osrelease });
    assert.equal(await missing.port.open(URL_OK), "opened", JSON.stringify(c));
    assert.deepEqual(missing.fakes.runs, [["cmd.exe", ["/c", "start", "", URL_OK]]], JSON.stringify(c));
    assert.equal(missing.port.reason, null);
  }
  const byName = opener("linux", { WSL_DISTRO_NAME: "SyntheticDistro" }, { found: ["wslview"] });
  await byName.port.open(URL_OK);
  assert.deepEqual(byName.fakes.reads, [], "WSL_DISTRO_NAME alone is enough; the kernel release is not read");
});

test("a plain linux kernel release is not WSL", async () => {
  const { port, fakes } = opener("linux", { DISPLAY: ":0" }, { found: ["wslview"], osrelease: LINUX_RELEASE });
  assert.equal(await port.open(URL_OK), "opened");
  assert.deepEqual(fakes.runs, [["xdg-open", [URL_OK]]]);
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
      assert.equal(await port.open(URL_OK), "printed", `${platform} ${JSON.stringify(env)}`);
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
    assert.equal(await port.open(URL_OK), "printed", JSON.stringify(env));
    assert.deepEqual(fakes.runs, [], JSON.stringify(env));
    assert.equal(port.reason, reason, JSON.stringify(env));
    const posix = opener("linux", { ...env, DISPLAY: ":0" });
    assert.equal(await posix.port.open(URL_OK), "opened", `POSIX variable names keep their case: ${JSON.stringify(env)}`);
    assert.deepEqual(posix.fakes.runs, [["xdg-open", [URL_OK]]]);
  }
});

test("any URL but Align's own loopback /ui link throws before a program runs", async () => {
  const bad = [
    `${URL_OK}&x=1`,
    `http://127.0.0.1:43210/ui#c=${CODE}&next=http://example.test/`,
    `http://localhost:43210/ui#c=${CODE}`,
    `http://127.0.0.2:43210/ui#c=${CODE}`,
    `http://example.test:43210/ui#c=${CODE}`,
    `http://[::1]:43210/ui#c=${CODE}`,
    `https://127.0.0.1:43210/ui#c=${CODE}`,
    `http://127.0.0.1:43210/other#c=${CODE}`,
    `http://127.0.0.1:43210/ui/state#c=${CODE}`,
    `http://127.0.0.1:43210/ui?x=1#c=${CODE}`,
    `http://127.0.0.1:43210/ui#c=${CODE.slice(1)}`,
    `http://127.0.0.1:43210/ui#c=${CODE}0`,
    `http://127.0.0.1:43210/ui#c=${CODE.toUpperCase()}`,
    `http://127.0.0.1:123456/ui#c=${CODE}`,
    `http://127.0.0.1:0/ui#c=${CODE}`,
    `http://127.0.0.1:65536/ui#c=${CODE}`,
    `http://127.0.0.1/ui#c=${CODE}`,
    `${URL_OK}\n`,
    ` ${URL_OK}`,
    `http://user@127.0.0.1:43210/ui#c=${CODE}`,
    "",
  ];
  // Every branch of the opener, including the ones that only print the link: a bad link must throw before any of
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
      for (const url of bad) {
        const label = `${platform} ${JSON.stringify(branch.env)} ${JSON.stringify(url)}`;
        const { port, fakes } = opener(platform, branch.env, { found: ["wslview"], osrelease: branch.osrelease });
        await assert.rejects(port.open(url), /only its own local Mission Control link/, label);
        assert.deepEqual(fakes.runs, [], label);
        assert.equal(port.reason, null, label);
      }
    }
  }
  const { port } = opener("darwin", {});
  await assert.rejects(port.open(undefined as unknown as string), /only its own local Mission Control link/);
  for (const ok of [`http://127.0.0.1:1/ui#c=${CODE}`, `http://127.0.0.1:65535/ui#c=${CODE}`]) {
    assert.equal(await opener("darwin", {}).port.open(ok), "opened", ok);
  }
});

test("a run that rejects is passed on to the caller", async () => {
  const failure = Object.assign(new Error("spawn xdg-open ENOENT (synthetic)"), { code: "ENOENT" });
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const { port, fakes } = opener(platform, { DISPLAY: ":0" }, { reject: failure });
    await assert.rejects(port.open(URL_OK), (err) => err === failure);
    assert.equal(fakes.runs.length, 1);
    assert.equal(port.reason, null);
  }
});

test("reason goes back to null after a later open, whether it opens, its run rejects or the link is refused", async () => {
  const env: NodeJS.ProcessEnv = {};
  const { port } = opener("linux", env);
  assert.equal(await port.open(URL_OK), "printed");
  assert.ok(port.reason);
  env.DISPLAY = ":0";
  assert.equal(await port.open(URL_OK), "opened");
  assert.equal(port.reason, null);

  // The same opener used twice (the TUI "o" key): a printed open, then one whose program fails.
  const failure = Object.assign(new Error("spawn xdg-open ENOENT (synthetic)"), { code: "ENOENT" });
  const failingEnv: NodeJS.ProcessEnv = {};
  const failing = opener("linux", failingEnv, { reject: failure });
  assert.equal(await failing.port.open(URL_OK), "printed");
  assert.equal(failing.port.reason, NO_DISPLAY_REASON);
  failingEnv.DISPLAY = ":0";
  await assert.rejects(failing.port.open(URL_OK), (err) => err === failure);
  assert.equal(failing.port.reason, null, "a rejected open leaves no reason from the open before it");

  // A printed open, then a link that is refused.
  delete failingEnv.DISPLAY;
  assert.equal(await failing.port.open(URL_OK), "printed");
  assert.ok(failing.port.reason);
  await assert.rejects(failing.port.open(""), /only its own local Mission Control link/);
  assert.equal(failing.port.reason, null, "a refused link leaves no reason from the open before it");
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
