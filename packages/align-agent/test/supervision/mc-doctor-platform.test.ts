// `align supervise doctor` and `align doctor` by platform. Windows has no mode bits (Node reports 0o777 for a folder
// and 0o666 for a file there), so on win32 doctor must not fail the home or align.db on their mode; it reports the D41
// and D42 verdict (platform/perms.ts inspectSupervisionHome: the place check and the access list read back, no grant)
// and prints one line per platform port (platform/index.ts platformPorts). Every win32 program run goes through a
// recording fake; no icacls, schtasks, browser or notifier starts. Homes, users, domains and salts are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { doctor, type Check } from "../../src/supervision/install/doctor.ts";
import { pluginHooksFile } from "../../src/install.ts";
import { inspectLocalTopologySync } from "../../src/local-topology.ts";
import { resolvePaths } from "../../src/paths.ts";
import { platformPorts } from "../../src/supervision/platform/index.ts";
import { PIPE_PREFIX } from "../../src/supervision/platform/ipc.ts";
import type { RunSync } from "../../src/supervision/platform/perms.ts";
import { servicePortFor } from "../../src/supervision/install/service.ts";
import { tmpDir } from "./helpers.ts";

const posixOnly = { skip: process.platform === "win32" ? "builds wide POSIX modes on disk" : false };
const WIN_ENV: NodeJS.ProcessEnv = {
  USERNAME: "sampleuser",
  USERDOMAIN: "SYNTH",
  SystemRoot: "C:\\Windows",
  USERPROFILE: "C:\\Users\\sampleuser",
  LOCALAPPDATA: "C:\\Users\\sampleuser\\AppData\\Local",
};
const SALT = "ab".repeat(32);

/** A supervision home with the modes Node reports on Windows: the folder 0o777, align.db and its -wal 0o666. */
function wideHome(): { root: string; home: string; env: NodeJS.ProcessEnv } {
  const root = tmpDir("align-mc-doctor-");
  const home = path.join(root, ".align-local");
  fs.mkdirSync(home);
  fs.chmodSync(home, 0o777);
  for (const f of ["align.db", "align.db-wal"]) {
    fs.writeFileSync(path.join(home, f), "");
    fs.chmodSync(path.join(home, f), 0o666);
  }
  fs.writeFileSync(path.join(home, "ipc-salt"), SALT);
  return { root, home, env: { HOME: root, ALIGN_HOME: home, ALIGN_SUPERVISION_HOME: home, PATH: "/usr/bin:/bin" } };
}

/** platformPorts("win32") over recording fakes; any program run other than the ones a test allows throws. */
function winPorts(allow: (cmd: string, args: readonly string[]) => string | undefined = () => undefined) {
  const runs: string[] = [];
  const runSync: RunSync = (cmd, args) => {
    runs.push(`${cmd} ${args.join(" ")}`);
    const out = allow(cmd, args);
    if (out === undefined) throw new Error(`unexpected program in a test: ${cmd}`);
    return out;
  };
  const ports = platformPorts("win32", {
    env: WIN_ENV,
    runSync,
    exec: async () => {
      throw new Error("doctor must not run an archive program");
    },
    opener: { run: async () => assert.fail("doctor must not open a browser"), which: () => null, readFile: () => null },
    notify: { run: async () => assert.fail("doctor must not show a notice"), findOnPath: () => null },
    os: { homedir: () => WIN_ENV.USERPROFILE!, tmpdir: () => "C:\\Users\\sampleuser\\AppData\\Local\\Temp", realpath: (p) => p, statfs: () => ({ bsize: 4096, blocks: 50_000_000, bavail: 20_000_000 }) },
  });
  return { ports, runs };
}

const named = (checks: Check[], name: string): Check[] => checks.filter((c) => c.name === name);
const noSocket = (root: string): string => path.join(root, "no-such.sock");

test("win32 doctor does not fail a home or ledger on mode bits Windows does not have, and reports the access list verdict", posixOnly, async () => {
  const { root, home, env } = wideHome();
  const { ports, runs } = winPorts();
  const asked: string[] = [];
  const checks = await doctor({ env, socketPath: noSocket(root), platform: "win32", ports, checkHome: (h) => (asked.push(h), { ok: true }) });
  assert.deepEqual(asked, [home], "the D41/D42 verdict is asked for the home once");
  assert.deepEqual(named(checks, "align home"), [{ level: "ok", name: "align home", detail: `${home} access list: only you, SYSTEM and Administrators` }]);
  assert.deepEqual(named(checks, "db permissions"), [], "no align.db mode failure on win32");
  assert.ok(!checks.some((c) => /expected (700|600)/.test(c.detail)), JSON.stringify(checks));
  // One line per platform port.
  const endpoint = named(checks, "endpoint");
  assert.equal(endpoint.length, 1);
  assert.equal(endpoint[0].level, "ok");
  assert.match(endpoint[0].detail, /^named pipe \\\\\.\\pipe\\align-supervise-[a-f0-9]{16}$/);
  assert.deepEqual(named(checks, "service manager"), [{ level: "ok", name: "service manager", detail: "task_scheduler" }]);
  assert.deepEqual(named(checks, "browser"), [{ level: "ok", name: "browser", detail: "align open starts rundll32.exe" }]);
  assert.equal(named(checks, "notify").length, 1);
  assert.deepEqual(named(checks, "archive"), [{ level: "ok", name: "archive", detail: "align clean --archive-to packs with tar.exe (bsdtar)" }]);
  assert.equal(named(checks, "disk").length, 1);
  assert.equal(named(checks, "disk")[0].level, "ok");
  assert.match(named(checks, "disk")[0].detail, /: 76\.3 GB free \(40 percent\)$/);
  assert.deepEqual(runs, [], "nothing ran: no icacls grant, no schtasks without an installed service");

  // A failing verdict is a failure, with the refusal align-d would print.
  const refused = await doctor({ env, socketPath: noSocket(root), platform: "win32", ports, checkHome: () => ({ ok: false, message: "Align cannot use it: synthetic reason." }) });
  assert.deepEqual(named(refused, "align home"), [{ level: "fail", name: "align home", detail: "Align cannot use it: synthetic reason." }]);
});

test("doctor says which coding apps run Align's hooks, and how to install them where none does", posixOnly, async () => {
  const { root, home, env } = wideHome();
  const user = path.join(root, "hooks-user");
  const align = path.join(user, ".align");
  fs.mkdirSync(path.join(user, ".claude"), { recursive: true });
  const of = async (over: { workspaceHome?: string }) =>
    named(await doctor({ env: { ...env, HOME: user, PATH: "/nowhere", CODEX_HOME: path.join(user, ".codex") }, socketPath: noSocket(root), ...over }), "hooks");
  assert.deepEqual(await of({}), [], "asked only where the Align home is known");
  const [none] = await of({ workspaceHome: align });
  assert.equal(none.level, "warn");
  assert.match(none.detail, /^Claude Code does not run Align's hooks yet, so Align only reads their logs.*`align install`/);
  const plugin = pluginHooksFile(resolvePaths({ HOME: user, ALIGN_HOME: align }));
  fs.mkdirSync(path.dirname(plugin), { recursive: true });
  fs.writeFileSync(plugin, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `node ${path.join(align, "bin", "current", "hook.js")}` }] }] } }));
  assert.deepEqual(await of({ workspaceHome: align }), [{ level: "ok", name: "hooks", detail: "Claude Code" }]);
  assert.ok(home);
  // A stopped service is one plain sentence with the command, not a socket error.
  const checks = await doctor({ env, socketPath: noSocket(root) });
  assert.deepEqual([...named(checks, "align-d"), ...named(checks, "mcp")].map((c) => c.detail), [
    "not running. Start it with `align open` (in the background) or `align supervise up` (in this terminal).", "not checked, because the service is not running",
  ]);
});

test("win32 doctor's default home check is the D41 place check plus the read-back, never the icacls grant", posixOnly, async () => {
  const { root, home, env } = wideHome();
  const { ports, runs } = winPorts();
  const checks = await doctor({ env, socketPath: noSocket(root), platform: "win32", ports });
  const row = named(checks, "align home");
  assert.equal(row.length, 1);
  assert.equal(row[0].level, "fail");
  // A POSIX temp folder is no Windows path, so the place half refuses before any program runs.
  assert.equal(row[0].detail.startsWith(`Align cannot use ${home} as its supervision home on Windows: it is not a full Windows path.`), true, row[0].detail);
  assert.deepEqual(runs, []);
  assert.deepEqual(named(checks, "db permissions"), []);
});

test("darwin and linux doctor still fail a home that is not 0700 and a ledger that is not 0600 (control)", posixOnly, async () => {
  const { root, home, env } = wideHome();
  for (const platform of ["darwin", "linux"] as const) {
    const checks = await doctor({ env, socketPath: noSocket(root), platform });
    assert.deepEqual(named(checks, "align home"), [{ level: "fail", name: "align home", detail: `${home} mode 777 (expected 700)` }], platform);
    assert.deepEqual(named(checks, "db permissions").map((c) => c.detail), [`${path.join(home, "align.db")} mode 666 (expected 600)`, `${path.join(home, "align.db-wal")} mode 666 (expected 600)`], platform);
    assert.match(named(checks, "endpoint")[0]?.detail ?? "", new RegExp(`^socket ${path.join(home, "supervise.sock").replace(/[.\\/]/g, "\\$&")}$`), platform);
  }
});

test("win32 doctor asks Task Scheduler whether an installed service's task is registered, and warns when it is not", posixOnly, async () => {
  const { root, home, env } = wideHome();
  fs.writeFileSync(path.join(home, "install.json"), JSON.stringify({ node: process.execPath, files: [], harnesses: [], mcp_url: "http://127.0.0.1:1/mcp", service: { kind: "task_scheduler", file: path.join(home, "align-supervise.task.xml") } }));
  const listed = winPorts((cmd, args) => (cmd === "schtasks" && args.join(" ") === "/Query /TN align-supervise" ? "" : undefined));
  const ok = await doctor({ env, socketPath: noSocket(root), platform: "win32", ports: listed.ports, checkHome: () => ({ ok: true }) });
  assert.deepEqual(named(ok, "service manager"), [{ level: "ok", name: "service manager", detail: "task_scheduler lists align-supervise" }]);
  assert.deepEqual(listed.runs, ["schtasks /Query /TN align-supervise"]);

  const missing = winPorts(() => undefined);
  const warned = await doctor({ env, socketPath: noSocket(root), platform: "win32", ports: missing.ports, checkHome: () => ({ ok: true }) });
  const row = named(warned, "service manager");
  assert.equal(row.length, 1);
  assert.equal(row[0].level, "warn");
  assert.match(row[0].detail, /^task_scheduler does not list align-supervise \(unexpected program in a test: schtasks\), so align-d does not start when you sign in; run align supervise uninstall, then align supervise install --start$/);
  assert.deepEqual(missing.runs, ["schtasks /Query /TN align-supervise"]);
});

test("win32 doctor with no ipc-salt yet warns that the pipe has no name", posixOnly, async () => {
  const { root, home, env } = wideHome();
  fs.rmSync(path.join(home, "ipc-salt"));
  const { ports } = winPorts();
  const checks = await doctor({ env, socketPath: noSocket(root), platform: "win32", ports, checkHome: () => ({ ok: true }) });
  const row = named(checks, "endpoint");
  assert.equal(row[0].level, "warn");
  assert.match(row[0].detail, /^no ipc-salt in .* yet, so the named pipe has no name; start align-d once/);
  assert.equal(ports.ipc.endpoint(home), PIPE_PREFIX + "unset");
});

test("the task scheduler port's registered() runs only schtasks /Query and reports a failure in one plain line", () => {
  const calls: string[] = [];
  const yes = servicePortFor("win32", (cmd, args) => (calls.push(`${cmd} ${args.join(" ")}`), ""), { env: WIN_ENV });
  assert.deepEqual(yes.registered?.("align-supervise"), { registered: true, note: null });
  const no = servicePortFor("win32", (cmd, args) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    throw new Error("ERROR: The system cannot find the file specified.\r\nsecond line\u202e");
  }, { env: WIN_ENV });
  assert.deepEqual(no.registered?.("align-supervise"), { registered: false, note: "ERROR: The system cannot find the file specified." });
  assert.deepEqual(calls, ["schtasks /Query /TN align-supervise", "schtasks /Query /TN align-supervise"]);
  for (const platform of ["darwin", "linux"] as const) assert.equal(servicePortFor(platform, () => assert.fail("nothing runs")).registered, undefined, platform);
});

test("align doctor's topology: on win32 the supervision home and align.db are not judged by mode bits; darwin and linux still are", posixOnly, () => {
  const { home, env } = wideHome();
  const win = inspectLocalTopologySync(env, { platform: "win32" });
  assert.equal(win.stores.supervision.modeOk, true);
  assert.equal(win.stores.supervision.dbModeOk, true);
  assert.deepEqual(win.warnings.filter((w) => w.code === "supervision_dir_mode" || w.code === "supervision_db_mode"), []);
  assert.match(win.paths.socketPath, /^\\\\\.\\pipe\\align-supervise-[a-f0-9]{16}$/, "the endpoint follows the platform too");
  for (const platform of ["darwin", "linux"] as const) {
    const top = inspectLocalTopologySync(env, { platform });
    assert.equal(top.stores.supervision.modeOk, false, platform);
    assert.equal(top.stores.supervision.dbModeOk, false, platform);
    assert.deepEqual(top.warnings.filter((w) => w.code.startsWith("supervision_") && w.code.endsWith("_mode")).map((w) => w.code).sort(), ["supervision_db_mode", "supervision_dir_mode"], platform);
    assert.equal(top.paths.socketPath, path.join(home, "supervise.sock"));
  }
});
