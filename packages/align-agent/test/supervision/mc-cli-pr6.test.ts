// PR 6 at the command line (PLAN PR 6 task 4): `align update` with no arguments is a usage error that says it does not
// update Align, the dispatch case in mcCommand reaches updateCommand, `align start --help` is unchanged, and plain
// `align sent` with v3 off keeps its receipt and gets the one ledger line only when Mission Control recorded sends.
// `align open` (task 10): it starts align-d when it is not running (install/start.ts) and says so, prints the one link
// line, and gives the opener only the launch file (D43), against a real align-d on a private socket under
// /tmp/align-mc-*; the opener's program runs are recorded fakes, so no browser opens, and the browser starter is checked
// with a fake spawn. Task 15: top, open and update are in MC_COMMANDS with their help lines, and the spawned CLI routes
// them (open --stop with no align-d exits 1, bare update exits 2).
// Every home, mission, recipient, link code and receipt in this file is SYNTHETIC; the CLI runs from source in
// temporary homes with the network and outside-program guard (mcChildEnv).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { commandHelp } from "../../src/commands/common.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { SENT_LEDGER_HINT } from "../../src/supervision/actions-cli.ts";
import { startInBackground } from "../../src/supervision/install/start.ts";
import { McStop } from "../../src/supervision/mc-person.ts";
import { noteUpFlags } from "../../src/supervision/up-flags.ts";
import { OVERRIDE_LABELS } from "../../src/supervision/engine/confirm.ts";
import { LOCK_OWN } from "../../src/supervision/engine/own-args.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { MC_COMMANDS, mcCommand } from "../../src/supervision/mc-cli.ts";
import { isLaunchFilePath, openerFor, type OpenerPort } from "../../src/supervision/platform/opener.ts";
import { BAD_LAUNCH_TEXT, browserRun, linkLine, OPEN_USAGE, OPENED_LINUX_TEXT, openCommand, UI_LINK } from "../../src/supervision/ui-cli.ts";
import type { UiClient } from "../../src/supervision/ui/client.ts";
import { SERVICE_DOWN_TEXT } from "../../src/supervision/ui/tui.ts";
import { UPDATE_USAGE, updateCommand } from "../../src/supervision/update-cli.ts";
import { tmpDir } from "./helpers.ts";
import { seedPendingSend } from "./mc-support/fixtures.ts";
import { fakeConfirm } from "./mc-support/ui-fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");

interface Home { root: string; home: string; sup: string; env: NodeJS.ProcessEnv }

/** A temporary machine: HOME, a workspace home that must never be created, and a supervision home (made when `ledger`). */
function machine(ledger: boolean, root = fs.realpathSync(tmpDir("align-mc-cli-pr6-"))): Home & { db: Db | null } {
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  let db: Db | null = null;
  if (ledger) {
    fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
    db = openDb(path.join(sup, "align.db"));
  }
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  return { root, home, sup, env, db };
}

const run = (h: Home, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: h.env, cwd: h.root, encoding: "utf8", timeout: 30_000 });

function io() {
  const o = { out: "", err: "" };
  return { o, io: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

test("bare align update exits 2 with the usage, which says it does not update Align; mcCommand dispatches update to it", async () => {
  const h = machine(false);
  const a = io();
  assert.equal(await updateCommand([], { HOME: h.home, ALIGN_HOME: h.sup }, { out: a.io.out, err: a.io.err }), 2);
  assert.equal(a.o.out, "");
  assert.equal(a.o.err, `${UPDATE_USAGE}\n`);
  assert.ok(a.o.err.includes("This writes a status update for a mission. It does not update Align."));
  assert.match(a.o.err, /^Usage: align update <mission> --for cofounder\|team\|pr\|jira /);
  // The same through the Mission Control registry: the dispatch case, a usage error and an unknown mission.
  const b = io();
  assert.equal(await mcCommand("update", [], { HOME: h.home, ALIGN_HOME: h.sup }, b.io), 2);
  assert.deepEqual(b.o, a.o);
  const c = io();
  assert.equal(await mcCommand("update", ["relay-refactor", "--for", "team"], { HOME: h.home, ALIGN_HOME: h.sup }, c.io), 2);
  assert.match(c.o.err, /^align update: no single mission matches "relay-refactor"\. Align has no missions recorded yet\./);
  // An agent asking to post is told it is the person's, before anything is read (McStop, exit 1).
  const d = io();
  assert.equal(await updateCommand(["relay-refactor", "--for", "pr", "--post-pr", "12"], { HOME: h.home, ALIGN_HOME: h.sup }, { out: d.io.out, err: d.io.err, personPresent: false }), 1);
  assert.match(d.o.err, /^align: align update --post-pr can only be run by a person in their own terminal\./);
  assert.equal(fs.existsSync(h.sup), false, "the supervision home is never created");
  // The approval window and the lock list name both new commands.
  assert.equal(OVERRIDE_LABELS.update_post_pr, "align update --post-pr");
  assert.equal(OVERRIDE_LABELS.audit_post_pr, "align audit --post-pr");
  assert.ok((LOCK_OWN as readonly string[]).includes("update --post-pr") && (LOCK_OWN as readonly string[]).includes("audit --post-pr"));
});

test("align start --help is unchanged: exactly the start lines of the help, exit 0, nothing created", () => {
  const h = machine(false);
  const r = run(h, "start", "--help");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${commandHelp("start")}\n`);
  assert.equal(r.stderr, "");
  assert.equal(fs.existsSync(path.join(h.home, ".align")), false);
  assert.equal(fs.existsSync(h.sup), false);
});

test("top, open and update are routed by src/cli.ts and each has its help lines in align --help (task 15)", () => {
  assert.ok(MC_COMMANDS.has("top") && MC_COMMANDS.has("open") && MC_COMMANDS.has("update"));
  const h = machine(false);
  const main = run(h, "--help");
  assert.equal(main.status, 0, main.stderr);
  // The open line says which page it opens; its own help says that the team's plan is in the web app align start runs.
  assert.ok(main.stdout.includes(
    "\n  align open [--print] [--stop]\n" +
    "                               open Mission Control in your browser: your agents on this computer and what they need\n" +
    "                               from you; starts the background service if it is not running\n",
  ), main.stdout);
  assert.match(main.stdout, /\n {2}align top \[--once\] \[--json\] \[--interval <n>s\] \[--ascii\] \[--no-color\] \[--offline\]\n {31}Mission Control in this terminal/);
  assert.match(main.stdout, /\n {2}align update <mission> --for cofounder\|team\|pr\|jira \[--window 24h\|7d\|30d\] \[--post-pr <n>\] \[--json\] \[--redact-blocked\]\n {31}write a status update for a mission from what Align recorded, /);
  assert.match(commandHelp("update"), /it does not update Align\./);
  // Every option align update takes is in its help lines and its usage, --allow-software-key included (in the
  // description: the default help keeps one line of options and its descriptions at column 31).
  for (const flag of ["--for", "--window", "--post-pr", "--allow-software-key", "--json", "--redact-blocked"]) {
    assert.ok(commandHelp("update").includes(`[${flag}`) || commandHelp("update").includes(` ${flag} `), `align --help names ${flag}`);
    assert.ok(UPDATE_USAGE.includes(flag), `the usage names ${flag}`);
  }
  for (const [cmd, first] of [
    ["top", "  align top [--once]"], ["open", "  align open [--print] [--stop]"], ["update", "  align update <mission> --for cofounder|team|pr|jira"],
  ] as const) {
    const help = commandHelp(cmd);
    assert.ok(help.startsWith(first), cmd);
    assert.ok(!help.includes("\n  align start "), `${cmd}: only its own lines, not the whole help`);
    const r = run(h, cmd, "--help");
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
    assert.equal(r.stdout, `${help}\n`, cmd);
    assert.equal(r.stderr, "");
    assert.doesNotMatch(help, /[\u2013\u2014]/, cmd);
  }
  // The audit receipt flags (task 4) have their own lines under align advanced, after the audit line align --help shows.
  const audit = commandHelp("audit");
  assert.match(audit, /^ {2}align audit --spend \[--window 7d\] \[--cold\] \[--json\] \[--mission <mission id>\]\n {31}what your agents spent/);
  assert.match(audit, /\n {2}align audit --pr-receipt \| --rubric \[--window 7d\] \[--mission <mission id>\] \[--redact-blocked\]\n {13}\[--post-pr <n> \[--allow-software-key\]\]\n/);
  assert.equal(fs.existsSync(path.join(h.home, ".align")), false, "help creates no workspace home");
  assert.equal(fs.existsSync(h.sup), false, "help creates no supervision home");
  assertNoShimRun();
});

test("align brief is the short form of align supervise brief, and every place that names a version names the package's", { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false }, async (t) => {
  const { version } = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")) as { version: string };
  const h = machine(true, fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"))); // short: it holds a real socket
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  h.db!.close();
  const off = run(h, "brief");
  assert.deepEqual([off.status, off.stdout, off.stderr], [1, "", `align: ${SERVICE_DOWN_TEXT}\n`]);
  assert.deepEqual([run(h, "supervise", "brief").stderr, run(h, "--version").stdout, run(h, "supervise", "version").stdout], [off.stderr, `${version}\n`, `${version}\n`]);
  assert.match(run(h, "brief", "--help").stdout, /^ {2}align brief \[--window 2h\|24h\|7d\|30d\]/);
  const d = await startDaemon({ home: h.sup, workers: false, privateSocket: true, wake: null, blockedProbe: false, env: h.env });
  t.after(() => d.close());
  // Asynchronously: this process serves the children.
  const live = async (...args: string[]) => (await promisify(execFile)(process.execPath, [CLI, ...args], { env: h.env, cwd: h.root, timeout: 30_000 })).stdout;
  assert.match(await live("brief"), /^Align brief, last 24h \(\S+ \d+, .+ to \S+ \d+, .+\)\n/, "the window names both days");
  assert.equal(JSON.parse(await live("top", "--json")).host.version, version);
  assert.match(await live("supervise", "doctor").catch((e: { stdout: string }) => e.stdout), new RegExp(`running \\(pid ${process.pid}, version ${version.replaceAll(".", "\\.")}\\)`));
  // The one command that starts the service in a terminal says what to do when it already runs.
  await assert.rejects(live("supervise", "up"), (e: { code: number; stderr: string }) => e.code === 1 && /^align: Align's background service is already running\. See your agents with `align open`\./.test(e.stderr));
  assertNoShimRun();
});

test("spawned: align open --stop with no background service exits 1 'not running'; bare align update exits 2 with its usage", () => {
  const h = machine(false);
  const r = run(h, "open", "--stop");
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, `align: ${SERVICE_DOWN_TEXT}\n`);
  const bare = run(h, "update");
  assert.equal(bare.status, 2, bare.stderr);
  assert.equal(bare.stdout, "");
  assert.equal(bare.stderr, `${UPDATE_USAGE}\n`);
  assert.ok(bare.stderr.includes("It does not update Align."));
  // Neither command creates a home: the workspace home is never touched and the supervision home stays absent.
  assert.equal(fs.existsSync(path.join(h.home, ".align")), false);
  assert.equal(fs.existsSync(h.sup), false);
  assertNoShimRun();
});

test("plain align sent with v3 off: 'Align has not been turned on here.', plus the ledger line on stderr only when the ledger has rows", () => {
  const bare = machine(false);
  const base = run(bare, "sent");
  assert.equal(base.status, 1);
  assert.equal(base.stdout, "");
  assert.match(base.stderr, /Align has not been turned on here\./);
  assert.ok(!base.stderr.includes(SENT_LEDGER_HINT));
  const empty = machine(true);
  empty.db!.close();
  const e = run(empty, "sent");
  assert.deepEqual([e.status, e.stdout, e.stderr], [base.status, base.stdout, base.stderr], "an empty ledger adds nothing");
  const rows = machine(true);
  seedPendingSend(rows.db!, {
    ts: Date.now() - 60_000, channel: "github_pr", operation: "pr_comment", status: "sent", blocked_reason: null, recipient_or_target: "synthetic-org/relay#12",
    subject_or_summary: "Align PR receipt", receipt_url: "https://github.com/synthetic-org/relay/pull/12", approval_expires_at: null,
  });
  rows.db!.close();
  const r = run(rows, "sent");
  assert.equal(r.status, base.status);
  assert.equal(r.stdout, base.stdout);
  assert.equal(r.stderr, `${SENT_LEDGER_HINT}\n${base.stderr}`);
  assert.equal(SENT_LEDGER_HINT, "Sends and pushes recorded by Mission Control: align sent --external.");
  for (const h of [bare, empty, rows]) assert.equal(fs.existsSync(path.join(h.home, ".align")), false, "the workspace home is never created");
  assertNoShimRun();
});

// ---- align open (task 10) ----------------------------------------------------------------------------------------------

const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };
const LINE = /^Mission Control: (http:\/\/127\.0\.0\.1:\d{1,5}\/ui#c=([a-f0-9]{32})) \(link works once, for 60 seconds\)$/;

/** A real align-d on a private socket in a short /tmp folder (socket paths have a length limit). */
async function uiDaemon(t: test.TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const d = await startDaemon({
    home: sup, workers: false, privateSocket: true, wake: null, env: { HOME: base, PATH: process.env.PATH },
    ui: { confirm: fakeConfirm({ mode: "terminal" }) },
  });
  t.after(async () => {
    await d.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { d, base, sup, env: { HOME: base, ALIGN_HOME: sup, PATH: process.env.PATH } as NodeJS.ProcessEnv };
}

/** An opener built on openerFor whose program runs are recorded (never started). */
function recordingOpener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string, fail?: Error) {
  const runs: { cmd: string; args: readonly string[] }[] = [];
  const opener = openerFor({
    platform, env, home, which: () => null, readFile: () => null,
    run: async (cmd, args) => {
      runs.push({ cmd, args });
      if (fail) throw fail;
    },
  });
  return { runs, opener };
}

test("align open --stop with no background service exits 1 with the not-running text and starts nothing", async () => {
  const sup = tmpDir("align-mc-open-");
  const a = io();
  const start = async (): Promise<string> => assert.fail("--stop starts nothing");
  assert.equal(await openCommand(["--stop"], { ALIGN_HOME: sup }, { ...a.io, start }), 1);
  assert.deepEqual(a.o, { out: "", err: `align: ${SERVICE_DOWN_TEXT}\n` });
  // Every transport failure that means "not running", and a service that is there but slow.
  for (const e of [{ code: "ENOENT" }, { code: "ECONNREFUSED" }, { code: "ETIMEDOUT" }, { code: "ECONNREFUSED", proof: "wrong" }]) {
    const c = io();
    const client: UiClient = { get: async () => ({ status: 0, json: null }), post: async () => { throw Object.assign(new Error("synthetic"), e); } };
    assert.equal(await openCommand([], { ALIGN_HOME: sup }, { ...c.io, client }), 1);
    assert.equal(c.o.err, `align: ${e.code === "ETIMEDOUT" ? "The Align background service is running but did not answer in time. Try again in a moment." : SERVICE_DOWN_TEXT}\n`, JSON.stringify(e));
  }
  assert.equal(SERVICE_DOWN_TEXT, "The Align background service is not running. Start it with `align open` (in the background) or `align supervise up` (in this terminal).");
});

test("align open starts the background service when it is not running, says so, and opens the page", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  fs.mkdirSync(sup, { mode: 0o700 });
  let d: Awaited<ReturnType<typeof startDaemon>> | null = null;
  t.after(async () => {
    await d?.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const asked: { home: string; env: NodeJS.ProcessEnv }[] = [];
  const start = async (home: string, env: NodeJS.ProcessEnv): Promise<string> => {
    asked.push({ home, env });
    d = await startDaemon({ home: sup, workers: false, privateSocket: true, wake: null, blockedProbe: false, env: { HOME: base, PATH: process.env.PATH }, ui: { confirm: fakeConfirm({ mode: "terminal" }) } });
    return "Started Align's background service (process 1). Stop it with `align supervise stop`.";
  };
  const env = { HOME: base, ALIGN_HOME: sup, PATH: process.env.PATH };
  const a = io();
  const { runs, opener } = recordingOpener("darwin", {}, sup);
  assert.equal(await openCommand([], env, { ...a.io, opener, platform: "darwin", start }), 0, a.o.err);
  assert.equal(a.o.err, "Align's background service is not running. Starting it...\nStarted Align's background service (process 1). Stop it with `align supervise stop`.\n");
  assert.match(a.o.out.split("\n")[0], LINE, "standard output starts with the link, as before");
  assert.equal(runs.length, 1, "the browser was started");
  assert.deepEqual(asked.map((x) => [x.home, x.env.ALIGN_HOME, x.env.ALIGN_SUPERVISION_HOME]), [[sup, path.join(base, ".align"), sup]]);
  // While it runs, nothing is started and nothing is said about it.
  const b = io();
  assert.equal(await openCommand(["--print"], env, { ...b.io, start }), 0, b.o.err);
  assert.equal(b.o.err, "");
  assert.equal(asked.length, 1);
  // A service that did not start: its own words, and no link.
  const c = io();
  const none = tmpDir("align-mc-open-");
  assert.equal(await openCommand([], { HOME: none, ALIGN_HOME: none }, { ...c.io, opener, start: async () => { throw new McStop("It did not start: synthetic.", 1); } }), 1);
  assert.deepEqual(c.o, { out: "", err: "Align's background service is not running. Starting it...\nalign: It did not start: synthetic.\n" });
  assert.equal(runs.length, 1);
});

test("starting in the background keeps the options the service last had, and says why it did not start", async () => {
  const home = tmpDir("align-mc-start-");
  const log = path.join(home, "supervise.log");
  fs.writeFileSync(log, "align: an older line\n");
  const calls: string[][] = [];
  let up = false;
  const runs = (after: () => void) => (args: string[], _env: NodeJS.ProcessEnv, at: string, to: string) => {
    calls.push(args);
    assert.deepEqual([at, to], [home, log]);
    after();
    return { pid: 4242, ended: () => !up };
  };
  const answers = async () => up;
  const go = (run: ReturnType<typeof runs>, waitMs = 1_000) => startInBackground(home, {}, answers, { platform: "darwin", run, waitMs });
  assert.equal(await go(runs(() => (up = true))), "Started Align's background service (process 4242). Stop it with `align supervise stop`.");
  noteUpFlags(home, ["--guardrails", "--steering", "--made-up"]);
  assert.equal(await go(runs(() => (up = true))), "Started Align's background service with --guardrails --steering (process 4242). Stop it with `align supervise stop`.");
  assert.deepEqual(calls, [["supervise", "up"], ["supervise", "up", "--guardrails", "--steering"]]);
  up = false;
  await assert.rejects(go(runs(() => fs.appendFileSync(log, "starting\nalign: The ledger is locked.\n"))), (e: McStop) => e.code === 1 && e.message === "Align's background service did not start: The ledger is locked." && e.hint === `Its log is ${log}.`);
  const slow = (args: string[]) => (calls.push(args), { pid: 1, ended: () => false });
  await assert.rejects(startInBackground(home, {}, answers, { platform: "darwin", run: slow, waitMs: 50 }), /has started and does not answer yet/);
});

test("spawned: align open --print starts the real service in the background, and align supervise stop ends it", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  const h: Home = {
    root: base, home: base, sup,
    env: mcChildEnv({ PATH: process.env.PATH, HOME: base, TMPDIR: base, ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1", CODEX_HOME: path.join(base, ".codex") }),
  };
  t.after(() => {
    run(h, "supervise", "stop");
    fs.rmSync(base, { recursive: true, force: true });
  });
  const go = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: h.env, cwd: h.root, encoding: "utf8", timeout: 90_000 });
  const first = go("open", "--print");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /^Align's background service is not running\. Starting it\.\.\.\nStarted Align's background service \(process \d+\)\. Stop it with `align supervise stop`\.\n$/);
  assert.match(first.stdout.trimEnd(), LINE);
  const again = go("open", "--print");
  assert.deepEqual([again.status, again.stderr], [0, ""]);
  assert.match(fs.readFileSync(path.join(sup, "supervise.log"), "utf8"), /See your agents with `align open`/);
  const stopped = go("supervise", "stop");
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /^Stopped Align supervision\./);
  assertNoShimRun();
});

test("align open --print prints the one link line on stdout and starts nothing", posixOnly, async (t) => {
  const u = await uiDaemon(t);
  const a = io();
  const { runs, opener } = recordingOpener("darwin", {}, u.sup);
  assert.equal(await openCommand(["--print"], u.env, { ...a.io, opener }), 0, a.o.err);
  assert.equal(a.o.err, "");
  const lines = a.o.out.split("\n");
  assert.equal(lines.length, 2, a.o.out);
  assert.equal(lines[1], "");
  const m = LINE.exec(lines[0]);
  assert.ok(m, lines[0]);
  assert.match(m[1], UI_LINK);
  assert.equal(lines[0], linkLine(m[1]));
  assert.deepEqual(runs, [], "--print opens nothing");
  // The same through the Mission Control registry.
  const b = io();
  assert.equal(await mcCommand("open", ["--print"], u.env, b.io), 0, b.o.err);
  assert.match(b.o.out.trimEnd(), LINE);
});

test("align open hands the opener the launch file, never the code; the code is only in the file and on stdout", posixOnly, async (t) => {
  const u = await uiDaemon(t);
  const a = io();
  const { runs, opener } = recordingOpener("darwin", {}, u.sup);
  assert.equal(await openCommand([], u.env, { ...a.io, opener }), 0, a.o.err);
  const [first, second] = a.o.out.trimEnd().split("\n");
  const code = LINE.exec(first)?.[2];
  assert.ok(code, first);
  assert.equal(second, process.platform === "linux" ? OPENED_LINUX_TEXT : "Opened in your browser.");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].cmd, "open");
  assert.equal(runs[0].args.length, 1);
  const file = runs[0].args[0];
  assert.ok(isLaunchFilePath(file, "darwin", u.sup), file);
  assert.equal(path.dirname(file), path.join(u.sup, "ui-launch"));
  for (const arg of [runs[0].cmd, ...runs[0].args]) assert.ok(!arg.includes(code), "no program argument carries the code");
  assert.ok(fs.readFileSync(file, "utf8").includes(code), "the launch file carries it");
  // Linux without a display, an SSH session and ALIGN_NO_BROWSER print the line and say why; nothing runs.
  for (const [platform, env, why] of [
    ["linux", {}, /No graphical display was found/],
    ["linux", { DISPLAY: ":0", SSH_CONNECTION: "192.0.2.1 22 192.0.2.2 22" }, /This is an SSH session/],
    ["darwin", { ALIGN_NO_BROWSER: "1" }, /ALIGN_NO_BROWSER is set/],
  ] as const) {
    const b = io();
    const rec = recordingOpener(platform, env, u.sup);
    assert.equal(await openCommand([], u.env, { ...b.io, opener: rec.opener, platform: platform === "linux" ? "linux" : "darwin" }), 0, b.o.err);
    const out = b.o.out.trimEnd().split("\n");
    assert.match(out[0], LINE);
    assert.match(out[1], why);
    assert.deepEqual(rec.runs, []);
  }
  // Linux with a display: xdg-open reports success even when a Snap or Flatpak browser cannot read the launch file in
  // the hidden home, so the note points at the printed link.
  const l = io();
  const xdg = recordingOpener("linux", { DISPLAY: ":0" }, u.sup);
  assert.equal(await openCommand([], u.env, { ...l.io, opener: xdg.opener, platform: "linux" }), 0, l.o.err);
  const lx = l.o.out.trimEnd().split("\n");
  assert.match(lx[0], LINE);
  assert.equal(lx[1], OPENED_LINUX_TEXT);
  assert.equal(OPENED_LINUX_TEXT, "Opened in your browser. If the page shows a file error (a Snap or Flatpak browser cannot read the launch file), open the link above instead.");
  assert.equal(xdg.runs.length, 1);
  assert.equal(xdg.runs[0].cmd, "xdg-open");
  // When the program cannot start, the line is still printed and the reason follows; the link stays usable.
  const c = io();
  const broken = recordingOpener("linux", { DISPLAY: ":0" }, u.sup, Object.assign(new Error("xdg-open was not found on PATH."), { code: "ENOENT" }));
  assert.equal(await openCommand([], u.env, { ...c.io, opener: broken.opener, platform: "linux" }), 0);
  const out = c.o.out.trimEnd().split("\n");
  assert.match(out[0], LINE);
  assert.equal(out[1], "The browser could not be started (xdg-open was not found on PATH.), so use the link above.");
  assert.equal(broken.runs.length, 1);
  assert.ok(!broken.runs[0].args.some((x) => x.includes(LINE.exec(out[0])![2])));
});

test("a reply whose link or launch file this version does not trust opens nothing and prints no link", async () => {
  const sup = tmpDir("align-mc-open-");
  const good = { url: `http://127.0.0.1:4100/ui#c=${"a".repeat(32)}`, launch_file: path.join(sup, "ui-launch", `launch-${"b".repeat(32)}.html`), port: 4100, expires_at: 1 };
  const cases: Record<string, unknown>[] = [
    { ...good, url: `http://example.test:4100/ui#c=${"a".repeat(32)}` },
    { ...good, url: `http://127.0.0.1:4100/ui?c=${"a".repeat(32)}` },
    { ...good, url: `${good.url} --flag` },
    { ...good, launch_file: "/tmp/ui-launch/launch-" + "b".repeat(32) + ".html" },
    { ...good, launch_file: path.join(sup, "ui-launch", "..", "evil.html") },
    { ...good, launch_file: "--help" },
    { ...good, launch_file: null },
  ];
  for (const json of cases) {
    const a = io();
    const { runs, opener } = recordingOpener("darwin", {}, sup);
    const client: UiClient = { get: async () => ({ status: 404, json: {} }), post: async () => ({ status: 200, json }) };
    assert.equal(await openCommand([], { ALIGN_HOME: sup }, { ...a.io, opener, client, platform: "darwin" }), 1, JSON.stringify(json));
    assert.equal(a.o.out, "");
    assert.equal(a.o.err, `align: ${BAD_LAUNCH_TEXT}\n`);
    assert.deepEqual(runs, []);
  }
  // The good reply goes through.
  const ok = io();
  const rec = recordingOpener("darwin", {}, sup);
  const client: UiClient = { get: async () => ({ status: 404, json: {} }), post: async () => ({ status: 200, json: good }) };
  assert.equal(await openCommand([], { ALIGN_HOME: sup }, { ...ok.io, opener: rec.opener, client, platform: "darwin" }), 0);
  assert.deepEqual(rec.runs, [{ cmd: "open", args: [good.launch_file] }]);
  // An older align-d without /ui, and one that is stopping.
  for (const [status, text] of [[404, /does not serve Mission Control/], [503, /is stopping/]] as const) {
    const b = io();
    const c2: UiClient = { get: async () => ({ status: 404, json: {} }), post: async () => ({ status, json: { error: "x" } }) };
    assert.equal(await openCommand([], { ALIGN_HOME: sup }, { ...b.io, client: c2 }), 1);
    assert.match(b.o.err, text);
  }
});

test("align open --stop closes the page; usage errors exit 2", posixOnly, async (t) => {
  const u = await uiDaemon(t);
  const a = io();
  assert.equal(await openCommand(["--stop"], u.env, a.io), 0, a.o.err);
  assert.equal(a.o.out, "Mission Control was not open.\n");
  const b = io();
  assert.equal(await openCommand(["--print"], u.env, b.io), 0, b.o.err);
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(b.o.out)?.[1]);
  assert.ok(port > 0);
  const c = io();
  assert.equal(await openCommand(["--stop"], u.env, c.io), 0, c.o.err);
  assert.equal(c.o.out, "Mission Control is closed. Its open browser pages stop working.\n");
  for (const argv of [["--print", "--stop"], ["--bogus"], ["now"], ["--print=1"], ["--print", "--print"]]) {
    const d = io();
    assert.equal(await openCommand(argv, u.env, d.io), 2, argv.join(" "));
    assert.ok(d.o.err.startsWith("align: ") && d.o.err.includes(OPEN_USAGE), d.o.err);
    assert.equal(d.o.out, "");
  }
});

/** A fake child_process.spawn: records each call, and the child exits as `exit` says (never, by default). */
function fakeSpawn(exit?: { code: number | null; signal?: string } | Error) {
  const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = [];
  const children: (EventEmitter & { unrefs: number })[] = [];
  const spawn = ((file: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ file, args, opts });
    const child = Object.assign(new EventEmitter(), { unrefs: 0, unref() { child.unrefs += 1; } });
    children.push(child);
    if (exit instanceof Error) setImmediate(() => child.emit("error", exit));
    else if (exit) setImmediate(() => child.emit("exit", exit.code, exit.signal ?? null));
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawn, calls, children };
}

test("the browser starter runs argv only, no shell, no window: rundll32 from System32 on Windows, a PATH program elsewhere", async () => {
  const win = fakeSpawn({ code: 0 });
  await browserRun({ platform: "win32", env: { SystemRoot: "D:\\WINNT" }, spawn: win.spawn })("rundll32.exe", ["url.dll,FileProtocolHandler", "C:\\synthetic\\ui-launch\\launch-x.html"]);
  assert.equal(win.calls.length, 1);
  assert.equal(win.calls[0].file, "D:\\WINNT\\System32\\rundll32.exe");
  assert.deepEqual(win.calls[0].args, ["url.dll,FileProtocolHandler", "C:\\synthetic\\ui-launch\\launch-x.html"]);
  assert.equal(win.calls[0].opts.cwd, "D:\\WINNT\\System32");
  assert.equal(win.calls[0].opts.shell, false);
  assert.equal(win.calls[0].opts.windowsHide, true);
  assert.equal(win.calls[0].opts.stdio, "ignore");

  const mac = fakeSpawn({ code: 0 });
  await browserRun({ platform: "darwin", env: {}, which: (n) => (n === "open" ? "/usr/bin/open" : null), spawn: mac.spawn })("open", ["/synthetic/ui-launch/launch-x.html"]);
  assert.deepEqual([mac.calls[0].file, mac.calls[0].args, mac.calls[0].opts.shell, mac.calls[0].opts.detached], ["/usr/bin/open", ["/synthetic/ui-launch/launch-x.html"], false, true]);

  const missing = fakeSpawn({ code: 0 });
  await assert.rejects(browserRun({ platform: "linux", env: {}, which: () => null, spawn: missing.spawn })("xdg-open", ["/x"]), { code: "ENOENT", message: "xdg-open was not found on PATH." });
  await assert.rejects(browserRun({ platform: "linux", env: {}, which: () => "relative/xdg-open", spawn: missing.spawn })("xdg-open", ["/x"]), { code: "ENOENT" });
  assert.deepEqual(missing.calls, [], "nothing starts without a full path");

  const failed = fakeSpawn({ code: 3 });
  await assert.rejects(browserRun({ platform: "linux", env: {}, which: () => "/usr/bin/xdg-open", spawn: failed.spawn })("xdg-open", ["/x"]), /xdg-open stopped with exit code 3\./);
  const errored = fakeSpawn(Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
  await assert.rejects(browserRun({ platform: "linux", env: {}, which: () => "/usr/bin/xdg-open", spawn: errored.spawn })("xdg-open", ["/x"]), { code: "EACCES" });

  // A starter that stays running (xdg-open running the browser in the foreground) is left running after the wait.
  const stays = fakeSpawn();
  await browserRun({ platform: "linux", env: {}, which: () => "/usr/bin/xdg-open", spawn: stays.spawn, waitMs: 20 })("xdg-open", ["/x"]);
  assert.equal(stays.children[0].unrefs, 1);
});
