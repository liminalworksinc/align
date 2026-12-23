// align watch add | list | cancel (PLAN PR 5 task 10) against a SYNTHETIC ledger in a temporary supervision home.
// Every repository, folder, session, mission, pull request, process id and label in this file is synthetic:
// repositories are fake git folders (no git binary), the GitHub port is a fake that records its calls, the clock is
// injected, and the runs of the real CLI get the network and outside-program guard through mcChildEnv.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp } from "../../src/commands/common.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { clearMissionCaches, ensureMission } from "../../src/supervision/engine/missions.ts";
import { LOCK_OWN, lockOwnCommand } from "../../src/supervision/engine/own-args.ts";
import { addWatch, watchCancelBinding, watchCancelRequest, watchHealConfirmed, watchHealRequest, type WatchRow } from "../../src/supervision/engine/watches.ts";
import { PERSON_ONLY_HINT, personOnlyText } from "../../src/supervision/mc-person.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { GH_OTHER_HOST_NOTE } from "../../src/supervision/platform/gh.ts";
import { OTHER_DEVICE_NOTE, AGENT_SESSION_HINT, CANCEL_CHANGED_TEXT, CANCEL_LEASE_WATCH, CANCEL_PERSON_WATCH, GH_MISSING_TEXT, SERVICE_NOT_RUNNING_NOTE, SERVICE_NO_WATCHES_NOTE, WATCH_USAGE, watchCommand, type WatchCliDeps } from "../../src/supervision/watch-cli.ts";
import { clearCommonDirCache, clearRepoCache } from "../../src/supervision/workstream.ts";
import { needsKeyText, notEnrolledHint, relaxWhat, v3ApprovalPort, windowsOverrideText } from "../../src/supervision/engine/confirm.ts";
import { fakeGithub } from "./mc-support/fake-ports.ts";
import { fakeApprovalPort, fakeVerifier, fakeWorktreeRepo, MC_T0, seedSession } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");
const NOW = MC_T0;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REPO = "octo-org/demo-repo";
const PERSON_ONLY = (what: string) => `align: ${what} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`;

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

interface Lab {
  root: string;
  home: string;
  /** The supervision home. Not created until a command creates the ledger. */
  sup: string;
  /** A fake checkout of demo-repo on main: the folder the commands run in. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  db: () => Db;
  rows: () => WatchRow[];
}

function lab(t: { after: (fn: () => void) => void }): Lab {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-watch-cli-")));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  const repo = fakeWorktreeRepo("demo-repo", "main", path.join(home, "code"));
  let db: Db | null = null;
  t.after(() => {
    if (db?.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (): Db => {
    if (!db || !db.isOpen) {
      fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
      db = openDb(path.join(sup, "align.db"));
    }
    return db;
  };
  return {
    root, home, sup, cwd: repo.main, env: { HOME: home, ALIGN_HOME: sup }, db: open,
    rows: () => open().prepare("SELECT * FROM watches ORDER BY created_at, watch_id").all() as unknown as WatchRow[],
  };
}

interface Ran { code: number; out: string; err: string }

/** Run `align watch <argv>` in the lab as a person (override with personPresent: false for an agent's shell). */
/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

/**
 * Run `align watch <argv>` as a person at their terminal who approves what they are asked (the fake approval key of
 * fixtures.ts), unless `over` says otherwise. With personPresent false it runs as an agent's shell, from a pipe.
 */
async function watch(l: Lab, argv: string[], over: WatchCliDeps = {}): Promise<Ran> {
  const o = { out: "", err: "" };
  const run = (): Promise<number> => watchCommand(argv, l.env, {
    out: (s) => void (o.out += s), err: (s) => void (o.err += s), now: () => NOW, cwd: l.cwd, personPresent: true, github: fakeGithub(), platform: "darwin",
    approvalPort: fakeApprovalPort({ now: () => NOW }), verifier: fakeVerifier(), clock: () => NOW, ...over,
  });
  const code = over.personPresent === false ? await run() : await asTerminal(run);
  return { code, ...o };
}

const usageError = (r: Ran, first: RegExp | string, label = ""): void => {
  assert.equal(r.code, 2, `${label} ${r.err}`);
  assert.equal(r.out, "", label);
  const [line] = r.err.split("\n");
  if (typeof first === "string") assert.equal(line, first, label);
  else assert.match(line, first, label);
  assert.ok(r.err.endsWith(`\n\n${WATCH_USAGE}`), `${label}: the usage text follows`);
};

test("add --pr --repo --auto-heal as a person: one pull request row, set by a person, checked every minute; the words alone (no add) do the same", async (t) => {
  const l = lab(t);
  const github = fakeGithub();
  const r = await watch(l, ["add", "--pr", "12", "--repo", REPO, "--auto-heal"], { github });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.deepEqual(github.calls, [], "--repo was given, so the GitHub CLI is not asked");
  const rows = l.rows();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.match(row.watch_id, /^wt_[a-f0-9]{16}$/);
  assert.deepEqual(
    { kind: row.kind, created_by: row.created_by, auto_heal: Number(row.auto_heal), poll: Number(row.poll_interval_ms), status: row.status, session: row.created_session_id },
    { kind: "github_pr", created_by: "human_cli", auto_heal: 1, poll: 60_000, status: "active", session: null },
  );
  assert.deepEqual(JSON.parse(row.target_json), { repo: REPO, pr: 12 });
  assert.equal(Number(row.expires_at), NOW + DAY, "the default 24 hours");
  assert.deepEqual(JSON.parse(row.notify_channels_json), ["desktop", "terminal"]);
  assert.equal(row.repo_root, l.cwd, "the folder's repository is recorded");
  const lines = r.out.trimEnd().split("\n");
  assert.equal(lines[0], `Watching: ${row.label} (${row.watch_id}), checked every 60 seconds until 2026-11-21 10:00 UTC.`);
  // The folder has no mission yet and no session was named, so the person is told nothing will be asked to fix it.
  assert.equal(lines[1], "This folder has no mission and no session was named, so a failing check is reported to you and no fix is asked for. Add --heal-session <id> to name the session.");
  assert.equal(lines[2], SERVICE_NOT_RUNNING_NOTE, "nothing answers at the service's socket");
  assert.equal(lines.length, 3);

  // The same words without `add`.
  const short = await watch(l, ["--pr", "13", "--repo", REPO, "--auto-heal"]);
  assert.equal(short.code, 0, short.err);
  const two = l.rows();
  assert.equal(two.length, 2);
  const second = two.find((w) => w.watch_id !== row.watch_id)!;
  assert.deepEqual(
    { kind: second.kind, created_by: second.created_by, auto_heal: Number(second.auto_heal), poll: Number(second.poll_interval_ms), target: JSON.parse(second.target_json) },
    { kind: "github_pr", created_by: "human_cli", auto_heal: 1, poll: 60_000, target: { repo: REPO, pr: 13 } },
  );
  // On Windows align-d runs too (PR 6): nothing answers at its named pipe here, so the note says it is not running.
  const win = await watch(l, ["add", "--ci", "4242", "--repo", REPO], { platform: "win32" });
  assert.equal(win.code, 0, win.err);
  assert.equal(win.out.trimEnd().split("\n").at(-1), SERVICE_NOT_RUNNING_NOTE);
  assert.deepEqual(JSON.parse(l.rows().find((w) => w.kind === "github_ci")!.target_json), { repo: REPO, run_id: 4242 });
});

test("add with a mission for the folder: the watch belongs to it, and --auto-heal names its newest session or the one --heal-session gives", async (t) => {
  const l = lab(t);
  const db = l.db();
  const mission = ensureMission(db, { repo_root: l.cwd, git_branch: "main" }, NOW - HOUR)!;
  seedSession(db, { session_id: "ses_synthetic_heal", mission_id: mission, repo_root: l.cwd, cwd: l.cwd, workstream_id: "demo-repo@main", started_at: NOW - HOUR, last_active_at: NOW - MIN });
  const r = await watch(l, ["add", "--pr", "12", "--repo", REPO, "--auto-heal"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\nWhen a check fails, Align sends its log to the newest session of this mission so it can fix it, at most \d+ times per commit and \d+ times in all\.\n/);
  const named = await watch(l, ["add", "--ci", "77", "--repo", REPO, "--auto-heal", "--heal-session", "ses_synthetic_heal", "--mission", mission]);
  assert.equal(named.code, 0, named.err);
  assert.match(named.out, /\nWhen a check fails, Align sends its log to session ses_synthetic_heal so it can fix it, /);
  const rows = l.rows();
  assert.deepEqual(rows.map((w) => w.mission_id), [mission, mission]);
  assert.equal(rows.find((w) => w.kind === "github_ci")!.wake_target_session_id, "ses_synthetic_heal");
  // An unknown mission and an unknown session are refusals (exit 1), not usage errors; nothing more is stored.
  const noMission = await watch(l, ["add", "--pid", "4243", "--mission", "ms_0000aaaa0000aaaa"]);
  assert.deepEqual([noMission.code, noMission.err], [1, "align: No mission with that id. Run align mission list.\n"]);
  const noSession = await watch(l, ["add", "--session", "ses_synthetic_missing"]);
  assert.deepEqual([noSession.code, noSession.err], [1, 'align: No session "ses_synthetic_missing".\n']);
  assert.equal(l.rows().length, 2);
});

test("add --auto-heal as a person asks for their approval key and binds the answer to the new watch; refused, on Windows, or from a shell that only looks like a person's, no watch is left", async (t) => {
  const l = lab(t);
  const db = l.db();
  const mission = ensureMission(db, { repo_root: l.cwd, git_branch: "main" }, NOW - HOUR)!;
  seedSession(db, { session_id: "ses_synthetic_heal", mission_id: mission, repo_root: l.cwd, cwd: l.cwd, workstream_id: "demo-repo@main", started_at: NOW - HOUR, last_active_at: NOW - MIN });
  const ARGV = ["add", "--pr", "12", "--repo", REPO, "--auto-heal", "--heal-session", "ses_synthetic_heal"];
  const confirmations = (): Record<string, unknown>[] => db.prepare("SELECT confirmation_id, kind, actor, bound_to FROM human_confirmations ORDER BY rowid").all().map((x) => ({ ...x }));

  // The person approves: one window, for exactly this watch, and the watchdog's check then accepts the row.
  const port = fakeApprovalPort({ now: () => NOW });
  const ok = await watch(l, ARGV, { approvalPort: port });
  assert.equal(ok.code, 0, ok.err);
  const [row] = l.rows();
  assert.deepEqual(port.requests, [watchHealRequest(row as never)]);
  assert.equal(port.requests[0].statement, "Let Align ask a session to fix failing checks on pull request 12 of octo-org/demo-repo? Align sends the failing check's log to session ses_synthetic_heal as its own message and may wake that session, which uses your plan or credit, at most 2 times per commit and 4 times in all.");
  assert.deepEqual(confirmations().map(({ confirmation_id: _id, ...rest }) => rest), [{ kind: "cli_override", actor: "human_cli", bound_to: `watch_auto_heal:${row.watch_id}` }]);
  assert.equal(watchHealConfirmed(db, fakeVerifier(), row as never), true);
  // A watch that sends nothing to a session asks for no approval.
  const plainPort = fakeApprovalPort({ now: () => NOW });
  assert.equal((await watch(l, ["add", "--pr", "13", "--repo", REPO], { approvalPort: plainPort })).code, 0);
  assert.equal(plainPort.requests.length, 0);
  const kept = l.rows().length;

  // The window is refused (what an agent under a pseudo-terminal gets: it cannot answer Touch ID or the key's
  // passphrase): the command stops and no watch was ever stored, so the watchdog had nothing to act on meanwhile.
  const refusing = fakeApprovalPort({ refuse: "cancelled", now: () => NOW });
  const refused = await watch(l, ["add", "--pr", "14", "--repo", REPO, "--auto-heal", "--heal-session", "ses_synthetic_heal"], { approvalPort: refusing });
  assert.deepEqual(refused, { code: 1, out: "", err: `align: ${needsKeyText("align watch add --auto-heal")} The approval was cancelled, so nothing changed.\n` });
  assert.equal(refusing.requests.length, 1);
  assert.deepEqual(l.rows().filter((w) => JSON.parse(w.target_json).pr === 14), [], "nothing changed: not even a cancelled row");
  assert.equal(confirmations().length, 1, "no new approval");
  // While the window is open the ledger holds no row for the watch; the row and its approval are written together.
  const seen: number[] = [];
  const slow = fakeApprovalPort({ now: () => NOW });
  const watching = { ...slow, confirm: async (req: Parameters<typeof slow.confirm>[0]) => {
    seen.push(l.rows().filter((w) => JSON.parse(w.target_json).pr === 17).length);
    return slow.confirm(req);
  } };
  assert.equal((await watch(l, ["add", "--pr", "17", "--repo", REPO, "--auto-heal", "--heal-session", "ses_synthetic_heal"], { approvalPort: watching })).code, 0);
  assert.deepEqual(seen, [0]);
  const late = l.rows().filter((w) => JSON.parse(w.target_json).pr === 17);
  assert.deepEqual(slow.requests, [watchHealRequest(late[0] as never)], "the approval names the row that was then stored");
  assert.equal(watchHealConfirmed(db, fakeVerifier(), late[0] as never), true);

  // Windows has no approval key, and a shell that is not a terminal is not a person: both stop before anything is
  // asked or stored. (personPresent says "a person" here, as a pseudo-terminal would; the approval check asks again.)
  const win = fakeApprovalPort({ platform: "win32", now: () => NOW });
  const onWindows = await watch(l, ["add", "--pr", "15", "--repo", REPO, "--auto-heal"], { approvalPort: win, platform: "win32" });
  assert.deepEqual(onWindows, { code: 1, out: "", err: `align: ${windowsOverrideText("align watch add --auto-heal")}\n` });
  const piped = fakeApprovalPort({ now: () => NOW });
  const o = { out: "", err: "" };
  const code = await watchCommand(["add", "--pr", "16", "--repo", REPO, "--auto-heal"], l.env, {
    out: (x) => void (o.out += x), err: (x) => void (o.err += x), now: () => NOW, cwd: l.cwd, personPresent: true, github: fakeGithub(), platform: "darwin", approvalPort: piped, verifier: fakeVerifier(),
  });
  assert.deepEqual([code, o.out, o.err], [1, "", `align: ${personOnlyText("align watch add --auto-heal")} ${PERSON_ONLY_HINT}\n`]);
  assert.deepEqual([win.requests.length, piped.requests.length], [0, 0]);
  assert.equal(l.rows().length, kept + 1, "only the approved one was stored");
  usageError(await watch(l, ["add", "--pid", "4243", "--allow-software-key"]), "align: --allow-software-key goes with --auto-heal.");
});

test("the own-command list holds watch add --auto-heal, in both spellings of the command and of the flag, and no other watch command", () => {
  assert.ok((LOCK_OWN as readonly string[]).includes("watch add --auto-heal"));
  for (const args of [
    ["watch", "add", "--pr", "12", "--repo", REPO, "--auto-heal"], ["watch", "add", "--auto-heal", "--ci", "4242"], ["watch", "--pr", "12", "--auto-heal"],
    ["watch", "add", "--pr", "12", "-auto-heal"], ["watch", "add", "--pr", "12", "--auto-heal=1"], ["watch", "-pr", "12", "-auto-heal"],
    ["watch", "add", "--pr", "12", "--auto-heal", "--heal-session", "ses_synthetic_other", "--allow-software-key"], ["--json", "watch", "add", "--pr", "12", "--auto-heal"],
    // Read as the flag even where the CLI would take it for a value and refuse: that only errs toward denying.
    ["watch", "add", "--pr", "12", "--label", "--auto-heal"],
  ]) assert.equal(lockOwnCommand(args), "watch add --auto-heal", args.join(" "));
  for (const args of [
    ["watch", "add", "--pr", "12", "--repo", REPO], ["watch", "--pr", "12"], ["watch", "add", "--pid", "4243"], ["watch", "add", "--session", "ses_synthetic_1", "--idle"],
    ["watch", "list"], ["watch", "list", "--all"], ["watch", "cancel", "wt_0000aaaa0000aaaa"], ["watch", "list", "--auto-heal"], ["watch", "cancel", "wt_0000aaaa0000aaaa", "--auto-heal"],
    ["watch", "add", "--pr", "12", "--label", "auto-heal"], ["watch", "add", "--pr", "12", "--heal-session", "ses_synthetic_other"], ["watch"], ["watch", "help"],
    ["mission", "list", "--auto-heal"],
  ]) assert.equal(lockOwnCommand(args), null, args.join(" "));
});

test("after add, the service is asked whether anything checks the watch: a socket file left behind by a killed service is not a running service", async (t) => {
  if (process.platform === "win32") return t.skip("private sockets need POSIX (no Windows runner)");
  // Under /tmp: a socket path has a short length limit on a Mac.
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-wc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const l = lab(t);
  const sup = path.join(root, "sup");
  const env: NodeJS.ProcessEnv = { HOME: l.home, ALIGN_HOME: sup };
  const add = async (pid: string, over: WatchCliDeps = {}): Promise<string[]> => {
    const o = { out: "", err: "" };
    // The default ports: the real question to the real socket of this temporary home.
    const code = await watchCommand(["add", "--pid", pid], env, { out: (s) => void (o.out += s), err: (s) => void (o.err += s), now: () => NOW, cwd: l.cwd, personPresent: true, platform: "darwin", ...over });
    assert.equal(code, 0, o.err);
    return o.out.trimEnd().split("\n");
  };
  // No socket file at all.
  assert.equal((await add("4241")).at(-1), SERVICE_NOT_RUNNING_NOTE);

  // A service ran here and was killed: its socket file stays, and nothing listens on it.
  const net = await import("node:net");
  const socket = path.join(sup, "supervise.sock");
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  fs.chmodSync(socket, 0o600);
  // Closing a server removes its file; a killed process does not. Put the dead file back the way it is left behind.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const stale = net.createServer();
  await new Promise<void>((resolve) => stale.listen(socket, resolve));
  fs.chmodSync(socket, 0o600);
  const kept = `${socket}.kept`;
  fs.linkSync(socket, kept);
  await new Promise<void>((resolve) => stale.close(() => resolve()));
  fs.renameSync(kept, socket);
  assert.equal(fs.lstatSync(socket).isSocket(), true, "the socket file is there");
  assert.equal((await add("4242")).at(-1), SERVICE_NOT_RUNNING_NOTE, "a file nobody listens on is not a service");

  // A service that answers and runs the watch worker: no note. One that answers without it: its own note.
  const withWorker = await add("4243", { health: async () => ({ ok: true, mission_control: { watches_active: 3 } }) });
  assert.match(withWorker.at(-1)!, /^Watching: /);
  const without = await add("4244", { health: async () => ({ ok: true }) });
  assert.equal(without.at(-1), SERVICE_NO_WATCHES_NOTE);
  assert.equal((await add("4245", { health: async () => ({ ok: true, mission_control: null }) })).at(-1), SERVICE_NO_WATCHES_NOTE);
  assert.equal(SERVICE_NO_WATCHES_NOTE, "The Align background service that is running does not check watches, so nothing checks this watch yet. Mission Control is off until a person turns it on with `align mission enable`. If it is on, the service is an earlier version or was started with --no-mission-control or ALIGN_MISSION_CONTROL=0: stop it and start it again with `align supervise up`.");
  // A question that fails is read as "not running", never as "running".
  assert.equal((await add("4246", { health: async () => { throw new Error("synthetic"); } })).at(-1), SERVICE_NOT_RUNNING_NOTE);
  assert.equal((await add("4247", { health: async () => null })).at(-1), SERVICE_NOT_RUNNING_NOTE);
});

test("add without --repo asks the GitHub CLI for the folder's repository; with no GitHub CLI it exits 1 with the install text and writes nothing", async (t) => {
  const l = lab(t);
  const github = fakeGithub({ whoRepo: { ok: true, value: REPO } });
  const r = await watch(l, ["add", "--pr", "12"], { github });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(github.calls, [{ method: "whoRepo", args: [l.cwd] }]);
  assert.deepEqual(JSON.parse(l.rows()[0].target_json), { repo: REPO, pr: 12 });

  const bare = lab(t);
  const missing = fakeGithub({ whoRepo: { ok: false, reason: "not_installed", note: "gh is not installed (synthetic)." } });
  const refused = await watch(bare, ["add", "--pr", "12"], { github: missing });
  assert.deepEqual(refused, { code: 1, out: "", err: `align: ${GH_MISSING_TEXT}\n` });
  assert.equal(GH_MISSING_TEXT, "Install the GitHub CLI (gh) or pass --repo.");
  assert.equal(fs.existsSync(bare.sup), false, "asked before anything is written: no ledger is left behind");
  // Any other failure names the way out too.
  const other = await watch(bare, ["add", "--ci", "9"], { github: fakeGithub({ whoRepo: { ok: false, reason: "error", note: "not a GitHub repository (synthetic)" } }) });
  assert.equal(other.code, 1);
  assert.equal(other.err, "align: Align could not tell which GitHub repository this folder belongs to. not a GitHub repository (synthetic) Or pass --repo <owner/name>.\n");
  // A clone from another GitHub host: `--repo` would name a repository on github.com, so it is not offered.
  const elsewhere = await watch(bare, ["add", "--pr", "12", "--auto-heal"], { github: fakeGithub({ whoRepo: { ok: false, reason: "error", note: GH_OTHER_HOST_NOTE } }) });
  assert.deepEqual(elsewhere, { code: 1, out: "", err: "align: This folder's repository is not on github.com. Align watches pull requests and CI runs on github.com only.\n" });
  const threw = await watch(bare, ["add", "--ci", "9"], { github: { whoRepo: async () => { throw new Error("synthetic failure"); } } });
  assert.deepEqual([threw.code, threw.err], [1, "align: Align could not ask the GitHub CLI which repository this folder belongs to. Pass --repo <owner/name>.\n"]);
  assert.equal(fs.existsSync(bare.sup), false);
});

test("usage errors exit 2 with one line and the usage text, and store nothing", async (t) => {
  const l = lab(t);
  const cases: [string[], RegExp | string][] = [
    [["add", "--pid", "0"], "align: --pid takes a process id from 1 to 4194304 (got 0)."],
    [["add", "--pid", "12x"], /^align: --pid takes a process id/],
    [["add", "--pr", "-1", "--repo", REPO], "align: --pr takes a pull request number (got -1)."],
    [["add", "--pr", "1.5", "--repo", REPO], /^align: --pr takes a pull request number/],
    [["add", "--ci", "0", "--repo", REPO], /^align: --ci takes the number of a GitHub Actions run/],
    [["add", "--pid", "4243", "--ttl", "30d"], "align: --ttl takes a time from 1m to 7d, such as 2h or 3d (got 30d)."],
    [["add", "--pid", "4243", "--ttl", "8d"], /^align: --ttl takes a time from 1m to 7d/],
    [["add", "--pid", "4243", "--ttl", "soon"], /^align: --ttl takes a time from 1m to 7d/],
    [["add", "--pr", "12", "--repo", "not a repo"], /^align: --repo takes a GitHub repository as owner\/name/],
    [["add"], "align: Say what to watch: --pid, --pr, --ci, --file or --session."],
    [["add", "--pid", "4243", "--pr", "12"], "align: A watch watches one thing: give only one of --pid, --pr."],
    [["add", "--pid", "4243", "--auto-heal"], "align: --auto-heal goes with --pr or --ci."],
    [["add", "--pid", "4243", "--repo", REPO], "align: --repo goes with --pr or --ci."],
    [["add", "--pid", "4243", "--idle"], "align: --idle goes with --session."],
    [["add", "--pid", "4243", "--regex", "x"], "align: --regex goes with --file."],
    [["add", "--pr", "12", "--repo", REPO, "--heal-session", "ses_synthetic_1"], "align: --heal-session needs --auto-heal."],
    [["add", "--file", "notes.txt", "--regex", "a", "--contains", "b"], "align: Give --regex or --contains, not both."],
    [["add", "--pid", "4243", "--notify", "pager"], /^align: --notify takes one or more of desktop, terminal, slack/],
    [["add", "--pid", "4243", "--mission", "relay"], /^align: --mission takes a mission id/],
    [["add", "--pid", "4243", "--cmd", "npm test"], "align: Unknown option --cmd."],
    [["add", "--pid"], "align: --pid needs a value."],
    [["add", "--pid", "4243", "--pid", "4244"], "align: --pid was given twice."],
    [["add", "4243"], /^align: Say what to watch|^align: align watch add takes only options/],
    [["list", "extra"], /^align: align watch list takes only --all and --json/],
    [["list", "--verbose"], "align: Unknown option --verbose."],
    [["cancel"], /^align: align watch cancel takes one watch id/],
    [["cancel", "wt_123"], /^align: align watch cancel takes one watch id/],
    [["bogus"], "align: Unknown watch command: bogus."],
    [[], "align: Name a watch command: add, list or cancel."],
  ];
  for (const [argv, first] of cases) usageError(await watch(l, argv), first, argv.join(" "));
  assert.equal(fs.existsSync(l.sup), false, "no usage error creates the ledger");
});

test("add reads --ttl, --label, --notify, --file with --regex or --contains, and --session with --idle", async (t) => {
  const l = lab(t);
  const db = l.db();
  seedSession(db, { session_id: "ses_synthetic_watched", repo_root: l.cwd, cwd: l.cwd, workstream_id: "demo-repo@main", started_at: NOW - HOUR, last_active_at: NOW - MIN });
  const file = path.join(l.cwd, "build.log");
  fs.writeFileSync(file, "synthetic build output\n");
  const ok = async (argv: string[]): Promise<WatchRow> => {
    const before = new Set(l.rows().map((w) => w.watch_id));
    const r = await watch(l, argv);
    assert.equal(r.code, 0, `${argv.join(" ")}: ${r.err}`);
    const added = l.rows().filter((w) => !before.has(w.watch_id));
    assert.equal(added.length, 1, argv.join(" "));
    return added[0];
  };
  const pid = await ok(["add", "--pid", "4243", "--ttl", "2h", "--label", "synthetic build", "--notify", "slack,desktop"]);
  assert.deepEqual(
    { kind: pid.kind, target: JSON.parse(pid.target_json), label: pid.label, expires: Number(pid.expires_at), poll: Number(pid.poll_interval_ms), notify: JSON.parse(pid.notify_channels_json) },
    { kind: "pid", target: { pid: 4243 }, label: "synthetic build", expires: NOW + 2 * HOUR, poll: 15_000, notify: ["desktop", "slack"] },
  );
  assert.equal(Number((await ok(["add", "--pid", "4244", "--ttl=7d"])).expires_at), NOW + 7 * DAY, "seven days is the longest");
  assert.equal(Number((await ok(["add", "--pid", "4245", "--ttl", "1m"])).expires_at), NOW + MIN);
  const mtime = await ok(["add", "--file", "build.log"]);
  assert.deepEqual({ kind: mtime.kind, target: JSON.parse(mtime.target_json) }, { kind: "file_mtime", target: { path: file } }, "a relative path is resolved against the folder the command runs in");
  const regex = await ok(["add", "--file", file, "--regex", "^done [0-9]+$"]);
  assert.deepEqual({ kind: regex.kind, target: JSON.parse(regex.target_json) }, { kind: "file_regex", target: { path: file, regex: "^done [0-9]+$" } });
  const contains = await ok(["add", "--file", file, "--contains", "build finished"]);
  assert.deepEqual({ kind: contains.kind, target: JSON.parse(contains.target_json) }, { kind: "file_regex", target: { path: file, contains: "build finished" } });
  const done = await ok(["add", "--session", "ses_synthetic_watched"]);
  assert.deepEqual({ kind: done.kind, target: JSON.parse(done.target_json) }, { kind: "session_done", target: { session_id: "ses_synthetic_watched" } });
  const idle = await ok(["add", "--session", "ses_synthetic_watched", "--idle"]);
  assert.deepEqual({ kind: idle.kind, target: JSON.parse(idle.target_json) }, { kind: "session_idle", target: { session_id: "ses_synthetic_watched", idle_minutes: 10 } });
  // A pattern the engine calls unsafe is a usage error; the engine's sentence is shown.
  const before = l.rows().length;
  const unsafe = await watch(l, ["add", "--file", file, "--regex", "(a+)+$"]);
  assert.equal(unsafe.code, 2, unsafe.err);
  assert.ok(unsafe.err.endsWith(`\n\n${WATCH_USAGE}`));
  assert.equal(l.rows().length, before);
});

test("from an agent's shell the watch is set by an agent, confined to its repository's remotes, and cannot ask for automatic fixes", async (t) => {
  const l = lab(t);
  const agent = { personPresent: false };
  const r = await watch(l, ["add", "--pid", "4243"], agent);
  assert.equal(r.code, 0, r.err);
  let rows = l.rows();
  assert.deepEqual(rows.map((w) => [w.kind, w.created_by, w.created_session_id]), [["pid", "agent_cli", null]]);
  // A pull request of a repository that no git remote of this folder names is refused.
  const other = await watch(l, ["add", "--pr", "12", "--repo", REPO], agent);
  assert.deepEqual([other.code, other.out], [1, ""]);
  assert.equal(other.err, "align: Agents can watch pull requests and CI runs only of a repository that a git remote of their own repository names.\n");
  // With the remote in the folder's git config (the folder the command runs in is passed to the engine), it is allowed.
  fs.writeFileSync(path.join(l.cwd, ".git", "config"), `[remote "origin"]\n\turl = git@github.com:${REPO}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  const mine = await watch(l, ["add", "--pr", "12", "--repo", REPO], agent);
  assert.equal(mine.code, 0, mine.err);
  // An agent's shell cannot say which session it is, so the forms that send text to a session are refused.
  for (const argv of [["add", "--pr", "13", "--repo", REPO, "--auto-heal"], ["--ci", "5", "--repo", REPO, "--auto-heal"]]) {
    const heal = await watch(l, argv, agent);
    assert.deepEqual([heal.code, heal.out], [1, ""], argv.join(" "));
    assert.equal(heal.err, `align: An agent can ask for automatic fixes only for its own session. ${AGENT_SESSION_HINT}\n`);
  }
  rows = l.rows();
  assert.deepEqual(rows.map((w) => [w.kind, w.created_by, Number(w.auto_heal)]).sort(), [["github_pr", "agent_cli", 0], ["pid", "agent_cli", 0]]);
  // Who is asking never comes from an argument.
  usageError(await watch(l, ["add", "--pid", "4250", "--created-by", "human_cli"], agent), "align: Unknown option --created-by.");
});

test("cancel: an agent's shell cannot cancel a watch a person set (the person-only text, row unchanged); a person can, and an agent can cancel an agent's", async (t) => {
  const l = lab(t);
  const db = l.db();
  const mine = addWatch(db, { kind: "pid", target: { pid: 4243 }, created_by: "human_cli", label: "synthetic deploy" }, NOW - MIN);
  const agents = addWatch(db, { kind: "pid", target: { pid: 4244 }, created_by: "agent_cli", label: "synthetic agent watch" }, NOW - MIN);
  const before = JSON.stringify(l.rows());
  const refused = await watch(l, ["cancel", mine.watch_id], { personPresent: false });
  assert.deepEqual(refused, { code: 1, out: "", err: PERSON_ONLY(CANCEL_PERSON_WATCH) });
  assert.equal(refused.err, "align: align watch cancel for a watch a person set can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assert.equal(JSON.stringify(l.rows()), before, "the row is unchanged");

  // The watch Align keeps on a cloud VM is the person's oversight of a paid machine: the same answer, and no change.
  const lease = addWatch(db, { kind: "cloud_vm_lease", target: { provider: "gcp", resource: "instance", names: ["gpu-test-1"], zone: "us-central1-a", project: null }, created_by: "auto_watcher" }, NOW - MIN);
  const leaseRefused = await watch(l, ["cancel", lease.watch_id], { personPresent: false });
  assert.deepEqual(leaseRefused, { code: 1, out: "", err: PERSON_ONLY(CANCEL_LEASE_WATCH) });
  assert.equal(l.rows().find((w) => w.watch_id === lease.watch_id)!.status, "active");
  // The person can, with their approval key (D46): one window, for exactly this row, bound to it.
  const leasePort = fakeApprovalPort({ now: () => NOW });
  assert.equal((await watch(l, ["cancel", lease.watch_id], { approvalPort: leasePort })).code, 0, "the person can");
  assert.deepEqual(leasePort.requests, [watchCancelRequest(lease)]);
  assert.equal(confirmationFor(db, lease.watch_id), 1);
  db.prepare("DELETE FROM watches WHERE watch_id = ?").run(lease.watch_id);
  // An agent's shell cannot send its watch's notices to Slack: refused, nothing added.
  const slack = await watch(l, ["add", "--pid", "4251", "--notify", "slack", "--label", "Align: tap Approve"], { personPresent: false });
  assert.deepEqual(slack, { code: 1, out: "", err: "align: A watch an agent adds can notify on the desktop and in the terminal only, not on Slack.\n" });
  assert.equal(JSON.stringify(l.rows()), before, "no row was added");

  const own = await watch(l, ["cancel", agents.watch_id], { personPresent: false });
  assert.deepEqual(own, { code: 0, out: `Cancelled: synthetic agent watch (${agents.watch_id}).\n`, err: "" });
  const minePort = fakeApprovalPort({ now: () => NOW });
  const person = await watch(l, ["cancel", mine.watch_id], { approvalPort: minePort });
  assert.deepEqual(person, { code: 0, out: `Cancelled: synthetic deploy (${mine.watch_id}).\n`, err: "" });
  assert.deepEqual(minePort.requests, [watchCancelRequest(mine)]);
  assert.equal(minePort.requests[0].statement, `Cancel the watch "synthetic deploy" (${mine.watch_id}) that a person set? Align will no longer check it or tell you when it changes.`);
  assert.equal(confirmationFor(db, mine.watch_id), 1);
  assert.deepEqual(l.rows().map((w) => w.status), ["cancelled", "cancelled"]);
  // A watch that already ended loosens nothing: no approval is asked for.
  const endedPort = fakeApprovalPort({ now: () => NOW });
  const again = await watch(l, ["cancel", mine.watch_id], { approvalPort: endedPort });
  assert.deepEqual(again, { code: 0, out: `That watch already ended (cancelled): synthetic deploy (${mine.watch_id}).\n`, err: "" });
  assert.equal(endedPort.requests.length, 0);
  const unknown = await watch(l, ["cancel", "wt_0000000000000000"]);
  assert.deepEqual(unknown, { code: 1, out: "", err: "align: No watch wt_0000000000000000.\n" });
});

/** How many approvals are bound to cancelling this watch. */
function confirmationFor(db: Db, watchId: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM human_confirmations WHERE kind = 'cli_override' AND bound_to = ?").get(watchCancelBinding(watchId)) as { n: number }).n);
}

test("D46: a shell that passes the terminal check but has no usable key cannot cancel a person's watch or a lease (the needs-your-key text, row unchanged); with the key it can; one that ended while asked spends no approval", async (t) => {
  const l = lab(t);
  const db = l.db();
  const lease = addWatch(db, { kind: "cloud_vm_lease", target: { provider: "gcp", resource: "instance", names: ["gpu-test-1"], zone: "us-central1-a", project: null }, created_by: "auto_watcher" }, NOW - MIN);
  const mine = addWatch(db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "human_cli", label: "synthetic pull request" }, NOW - MIN);
  const agents = addWatch(db, { kind: "pid", target: { pid: 4244 }, created_by: "agent_cli", label: "synthetic agent watch" }, NOW - MIN);
  const status = (id: string): string => l.rows().find((w) => w.watch_id === id)!.status;
  const KEY = needsKeyText("align watch cancel");

  for (const row of [mine, lease]) {
    // No key set up, and a window the caller cannot answer (what an agent under a pseudo-terminal gets): refused.
    for (const [refuse, hint] of [["not_enrolled", notEnrolledHint("darwin")], ["cancelled", "The approval was cancelled, so nothing changed."], ["invalid", "The approval did not verify, so nothing changed. Run the command again."]] as const) {
      const port = fakeApprovalPort({ refuse, now: () => NOW });
      const r = await watch(l, ["cancel", row.watch_id], { approvalPort: port });
      assert.deepEqual(r, { code: 1, out: "", err: `align: ${KEY} ${hint}\n` }, `${row.kind} ${refuse}`);
      assert.deepEqual(port.requests, [watchCancelRequest(row)]);
      assert.equal(status(row.watch_id), "active", `${row.kind} ${refuse}: the row is unchanged`);
    }
    // Windows has no approval key: refused before any window, nothing changes.
    const win = fakeApprovalPort({ platform: "win32", now: () => NOW });
    assert.deepEqual(await watch(l, ["cancel", row.watch_id], { approvalPort: win, platform: "win32" }), { code: 1, out: "", err: `align: ${windowsOverrideText("align watch cancel")}\n` });
    // The person check passes (no agent markers) but stdout is a pipe, not a terminal: the person-only text, no window.
    const piped = fakeApprovalPort({ now: () => NOW });
    const o = { out: "", err: "" };
    const code = await watchCommand(["cancel", row.watch_id], l.env, {
      out: (x) => void (o.out += x), err: (x) => void (o.err += x), now: () => NOW, cwd: l.cwd, personPresent: true, platform: "darwin", approvalPort: piped, verifier: fakeVerifier(),
    });
    assert.deepEqual([code, o.out, o.err], [1, "", `align: ${personOnlyText("align watch cancel")} ${PERSON_ONLY_HINT}\n`]);
    assert.deepEqual([win.requests.length, piped.requests.length], [0, 0]);
    assert.equal(status(row.watch_id), "active");
  }
  assert.equal(l.db().prepare("SELECT COUNT(*) AS n FROM human_confirmations").get()!.n, 0, "no approval was recorded for any refusal");

  // A watch that changed while the person was asked is not the one they approved: nothing is cancelled or bound.
  // (Its decision is a second earlier than the one below: one signed decision is never recorded twice.)
  const changing = fakeApprovalPort({ now: () => NOW - 1_000 });
  const moved = { ...changing, confirm: async (req: Parameters<typeof changing.confirm>[0]) => {
    db.prepare("UPDATE watches SET target_json = ? WHERE watch_id = ?").run(JSON.stringify({ repo: REPO, pr: 13 }), mine.watch_id);
    return changing.confirm(req);
  } };
  assert.deepEqual(await watch(l, ["cancel", mine.watch_id], { approvalPort: moved }), { code: 1, out: "", err: `align: ${CANCEL_CHANGED_TEXT}\n` });
  assert.deepEqual([status(mine.watch_id), confirmationFor(db, mine.watch_id)], ["active", 0]);
  db.prepare("UPDATE watches SET target_json = ? WHERE watch_id = ?").run(mine.target_json, mine.watch_id);

  // A watch that fired while the person was asked: it already ended, so nothing is loosened, the approval is not
  // spent, and the person is told it ended rather than that it was cancelled.
  const firing = fakeApprovalPort({ now: () => NOW - 2_000 });
  const fired = { ...firing, confirm: async (req: Parameters<typeof firing.confirm>[0]) => {
    db.prepare("UPDATE watches SET status = 'triggered' WHERE watch_id = ?").run(mine.watch_id);
    return firing.confirm(req);
  } };
  assert.deepEqual(await watch(l, ["cancel", mine.watch_id], { approvalPort: fired }), {
    code: 0, out: `That watch already ended (triggered): synthetic pull request (${mine.watch_id}).\n`, err: "",
  });
  assert.deepEqual(firing.requests, [watchCancelRequest(mine)]);
  assert.deepEqual([status(mine.watch_id), confirmationFor(db, mine.watch_id)], ["triggered", 0]);
  db.prepare("UPDATE watches SET status = 'active' WHERE watch_id = ?").run(mine.watch_id);

  // With the key: both are cancelled, each with one window for exactly that row and one approval bound to it.
  for (const row of [mine, lease]) {
    const port = fakeApprovalPort({ now: () => NOW });
    const r = await watch(l, ["cancel", row.watch_id], { approvalPort: port });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^Cancelled: /);
    assert.deepEqual(port.requests, [watchCancelRequest(row)]);
    assert.deepEqual([status(row.watch_id), confirmationFor(db, row.watch_id)], ["cancelled", 1]);
  }
  assert.match(watchCancelRequest(lease).statement, /^Cancel the watch Align keeps on ".+" \(wt_[a-f0-9]{16}\)\? Align will no longer tell you when that machine or notebook is left running\.$/);
  // An agent's watch takes no key, from a person's terminal or from an agent's shell; nor does a watch past its end time.
  const agentPort = fakeApprovalPort({ refuse: "not_enrolled", now: () => NOW });
  assert.deepEqual(await watch(l, ["cancel", agents.watch_id], { approvalPort: agentPort }), { code: 0, out: `Cancelled: synthetic agent watch (${agents.watch_id}).\n`, err: "" });
  const old = addWatch(db, { kind: "pid", target: { pid: 4245 }, created_by: "human_cli", label: "synthetic short", ttl_ms: MIN }, NOW - 2 * MIN);
  assert.equal((await watch(l, ["cancel", old.watch_id], { approvalPort: agentPort })).code, 0);
  assert.equal(agentPort.requests.length, 0);
  assert.equal(status(old.watch_id), "cancelled");
});

test("D46, the real CLI under a pseudo-terminal with a key that terminal cannot use: cancelling a lease is refused with the needs-your-key text and the lease stays", {
  skip: process.platform === "win32" ? "needs script(1) for a pseudo-terminal" : false,
}, async (t) => {
  const l = lab(t);
  const db = l.db();
  const lease = addWatch(db, { kind: "cloud_vm_lease", target: { provider: "gcp", resource: "instance", names: ["gpu-test-1"], zone: "us-central1-a", project: null }, created_by: "auto_watcher" }, Date.now() - MIN);
  db.close();
  // The approval key is set up as a software key held in this process's memory only, so the CLI child neither builds
  // nor runs the Swift approval window (D39), and what it is given does not verify.
  const answer = await v3ApprovalPort({ HOME: l.home, ALIGN_HOME: l.sup }, { helper: softwareHelper(Date.now, { assurance: "software-key" }), platform: "darwin", io: { err: () => {} } })
    .confirm({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: Date.now() + HOUR }), statement: "Let agents work on relay-refactor?" });
  assert.ok(!("refused" in answer));
  // ALIGN_ALLOW_SOFTWARE_KEY: without it a Mac counts that key as no key.
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: l.home, ALIGN_HOME: path.join(l.home, ".align"), ALIGN_SUPERVISION_HOME: l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1", ALIGN_ALLOW_SOFTWARE_KEY: "1" });
  const command = [process.execPath, CLI, "watch", "cancel", lease.watch_id];
  const quote = (x: string) => `'${x.replaceAll("'", "'\\''")}'`;
  const [file, args] = process.platform === "darwin" ? ["script", ["-q", "/dev/null", ...command]] : ["script", ["-qec", command.map(quote).join(" "), "/dev/null"]];
  const r = spawnSync(file, args as string[], { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], cwd: l.cwd });
  const out = `${r.stdout}${r.stderr}`.replace(/^\^D\x08\x08/, "").replaceAll("\r\n", "\n");
  assert.equal(out, `align: ${needsKeyText("align watch cancel")} The approval did not verify, so nothing changed. Run the command again.\n`);
  assert.equal(r.status, 1);
  assert.equal(l.rows().find((w) => w.watch_id === lease.watch_id)!.status, "active", "the lease still tells the person about the machine");
  assertNoShimRun();
});

test("list: the active watches as a table, --all adds the ended ones, --json is a JSON array; nothing is written or created", async (t) => {
  const empty = lab(t);
  assert.deepEqual(await watch(empty, ["list"]), { code: 0, out: "No active watches. align watch list --all shows the ones that ended.\n", err: "" });
  assert.deepEqual(await watch(empty, ["list", "--all"]), { code: 0, out: "No watches.\n", err: "" });
  assert.deepEqual(await watch(empty, ["list", "--json"]), { code: 0, out: "[]\n", err: "" });
  assert.deepEqual(await watch(empty, ["cancel", "wt_0000000000000000"]), { code: 1, out: "", err: "align: No watch wt_0000000000000000.\n" });
  assert.equal(fs.existsSync(empty.sup), false, "list and cancel never create the supervision home");

  const l = lab(t);
  const db = l.db();
  const pid = addWatch(db, { kind: "pid", target: { pid: 4243 }, created_by: "human_cli", label: "synthetic deploy \u001b[2J" }, NOW - 10 * MIN);
  // An agent's pull request watch needs the repository among its folder's git remotes.
  fs.writeFileSync(path.join(l.cwd, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/${REPO}.git\n`);
  const pr = addWatch(db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "agent_mcp", auto_heal: false, repo_root: l.cwd, cwd: l.cwd }, NOW - 5 * MIN);
  const old = addWatch(db, { kind: "pid", target: { pid: 4245 }, created_by: "human_cli", label: "synthetic short", ttl_ms: MIN }, NOW - 30 * MIN);
  const ended = addWatch(db, { kind: "pid", target: { pid: 4246 }, created_by: "agent_cli", label: "synthetic ended" }, NOW - 20 * MIN);
  db.prepare("UPDATE watches SET last_checked_at = ?, last_state_summary = 'running' WHERE watch_id = ?").run(NOW - 5_000, pid.watch_id);
  db.prepare("UPDATE watches SET status = 'triggered', triggered_at = ?, trigger_reason = 'Process 4246 exited.' WHERE watch_id = ?").run(NOW - 15 * MIN, ended.watch_id);
  db.close();
  const stat = fs.statSync(path.join(l.sup, "align.db"));

  const active = await watch(l, ["list"]);
  assert.equal(active.code, 0, active.err);
  const lines = active.out.trimEnd().split("\n");
  assert.match(lines[0], /^ID\s+KIND\s+LABEL\s+STATUS\s+LAST CHECK\s+NEXT CHECK\s+SET BY$/);
  assert.equal(lines.length, 3, "the header and the two active watches; the one past its end time and the one that fired are left out");
  const pidLine = lines.find((x) => x.startsWith(pid.watch_id))!;
  assert.match(pidLine, /\s+pid\s+synthetic deploy \[2J\s+active\s+5 seconds ago\s+in 10 seconds\s+you$/);
  assert.doesNotMatch(active.out, /\u001b/, "control characters in a label are not printed");
  assert.match(lines.find((x) => x.startsWith(pr.watch_id))!, /\s+github_pr\s+.*\s+active\s+never\s+now\s+agent$/);

  const all = await watch(l, ["list", "--all"]);
  assert.equal(all.out.trimEnd().split("\n").length, 5);
  assert.match(all.out, new RegExp(`^${old.watch_id}\\s+pid\\s+synthetic short\\s+expired\\s+never\\s+-\\s+you$`, "m"));
  assert.match(all.out, new RegExp(`^${ended.watch_id}\\s+pid\\s+synthetic ended\\s+triggered\\s+never\\s+-\\s+agent$`, "m"));

  const json = await watch(l, ["list", "--json"]);
  assert.equal(json.code, 0, json.err);
  const parsed = JSON.parse(json.out) as Record<string, unknown>[];
  assert.ok(Array.isArray(parsed));
  assert.deepEqual(parsed.map((w) => w.watch_id).sort(), [pid.watch_id, pr.watch_id].sort());
  const one = parsed.find((w) => w.watch_id === pid.watch_id)!;
  assert.deepEqual(one, {
    watch_id: pid.watch_id, kind: "pid", label: "synthetic deploy [2J", status: "active", created_by: "human_cli", mission_id: null, target: { pid: 4243 }, auto_heal: false,
    heal_session_id: null, notify: ["desktop", "terminal"], poll_interval_ms: 15_000, created_at: new Date(NOW - 10 * MIN).toISOString(), expires_at: new Date(NOW - 10 * MIN + DAY).toISOString(),
    last_checked_at: new Date(NOW - 5_000).toISOString(), next_check_at: new Date(NOW + 10_000).toISOString(), last_state_summary: "running", trigger_reason: null, triggered_at: null,
  });
  const allJson = JSON.parse((await watch(l, ["list", "--all", "--json"])).out) as Record<string, unknown>[];
  assert.equal(allJson.length, 4);
  assert.deepEqual(allJson.find((w) => w.watch_id === ended.watch_id), {
    ...allJson.find((w) => w.watch_id === ended.watch_id), status: "triggered", next_check_at: null, trigger_reason: "Process 4246 exited.", triggered_at: new Date(NOW - 15 * MIN).toISOString(),
  });
  assert.equal(allJson.find((w) => w.watch_id === old.watch_id)!.status, "expired");
  // list opens the ledger read-only: the file is byte for byte what it was.
  const after = fs.statSync(path.join(l.sup, "align.db"));
  assert.deepEqual([after.size, after.mtimeMs], [stat.size, stat.mtimeMs]);
});

test("add --file on another file system than the home folder says that a folder that stops answering makes hooks late; on the home folder's, or for another kind of watch, it says nothing", async (t) => {
  const l = lab(t);
  const file = path.join(l.cwd, "build.log");
  fs.writeFileSync(file, "synthetic line\n");
  // The device ids are given: the home folder is on device 1; the watched file, or the folder above a file that is
  // not there yet, is on the device this test names. No mount is made and nothing outside the lab is read.
  const on = (device: number | null, missing: string[] = []) => (p: string): number | null => (p === l.home ? 1 : missing.includes(p) ? null : device);
  // The note says what Align knows: a different file system (a device id), which may or may not be a network folder.
  assert.match(OTHER_DEVICE_NOTE, /^Note: this file is on a different file system than your home folder \(/);
  assert.ok(!/same disk/.test(OTHER_DEVICE_NOTE));
  const same = await watch(l, ["add", "--file", file], { deviceOf: on(1) });
  assert.equal(same.code, 0, same.err);
  assert.ok(!same.out.includes(OTHER_DEVICE_NOTE), same.out);
  for (const argv of [["add", "--file", file], ["add", "--file", file, "--contains", "build finished"]]) {
    const other = await watch(l, argv, { deviceOf: on(7) });
    assert.equal(other.code, 0, other.err);
    assert.equal(other.out.split("\n").filter((x) => x === OTHER_DEVICE_NOTE).length, 1, other.out);
    assert.equal(other.err, "");
  }
  // A file that does not exist yet: the nearest folder above it that does exist decides.
  const later = path.join(l.cwd, "out", "train.log");
  const absent = await watch(l, ["add", "--file", later], { deviceOf: on(7, [later, path.dirname(later)]) });
  assert.equal(absent.code, 0, absent.err);
  assert.ok(absent.out.includes(OTHER_DEVICE_NOTE), absent.out);
  // A device that cannot be read (the home folder's or every folder's above the file): no note, and no failure.
  const unknown = await watch(l, ["add", "--file", file, "--contains", "a second text"], { deviceOf: () => null });
  assert.equal(unknown.code, 0, unknown.err);
  assert.ok(!unknown.out.includes(OTHER_DEVICE_NOTE));
  // A watch that reads no file never gets the note.
  const pid = await watch(l, ["add", "--pid", "4243"], { deviceOf: on(7) });
  assert.equal(pid.code, 0, pid.err);
  assert.ok(!pid.out.includes(OTHER_DEVICE_NOTE));
  assert.doesNotMatch(OTHER_DEVICE_NOTE, /[\u2013\u2014]/);
});

test("help: align watch --help prints the watch lines, the command prints its own usage, and the registry routes it", async (t) => {
  const help = commandHelp("watch");
  const lines = help.split("\n");
  assert.equal(lines[0], "  align watch add --pid <n> | --pr <n> [--auto-heal] [--heal-session <id>] | --ci <run> | --session <id> [--idle]");
  // Both ways to watch a file's text are in the short help: a person who only sees --regex writes a pattern for plain text.
  assert.equal(lines[1], "             | --file <path> [--regex <r> | --contains <text>]");
  assert.ok(lines.some((x) => x.startsWith("  align watch list [--all] [--json] | cancel <watch id>")));
  assert.match(help, /--repo <owner\/name>\] \[--label <text>\] \[--ttl 2h\] \[--notify desktop,terminal,slack\] \[--mission <mission id>\]/);
  assert.doesNotMatch(help, /align remote|align mission/);
  for (const line of lines) assert.ok(line.length <= 160, line);
  // The real CLI: `align watch --help` prints those lines and exits 0 without creating anything.
  const l = lab(t);
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: l.home, ALIGN_HOME: path.join(l.home, ".align"), ALIGN_SUPERVISION_HOME: l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const r = spawnSync(process.execPath, [CLI, "watch", "--help"], { env, encoding: "utf8", timeout: 60_000, cwd: l.cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${help}\n`);
  assert.ok(r.stdout.split("\n").some((x) => x.startsWith("  align watch add")));
  assert.equal(fs.existsSync(path.join(l.home, ".align")), false);
  assert.equal(fs.existsSync(l.sup), false);
  // The command's own usage text, and the registry.
  const own = await watch(l, ["help"]);
  assert.deepEqual(own, { code: 0, out: WATCH_USAGE, err: "" });
  assert.deepEqual(await watch(l, ["add", "--pid", "4243", "-h"]), { code: 0, out: WATCH_USAGE, err: "" });
  assert.match(WATCH_USAGE, /^usage: align watch add --pid <n> \| --pr <n> \[--auto-heal\] \[--heal-session <id>\] \| --ci <run> \| --file <path> \[--regex <r> \| --contains <text>\] \| --session <id> \[--idle\]\n/);
  assert.doesNotMatch(WATCH_USAGE, /[\u2013\u2014]/);
  const o = { out: "", err: "" };
  assert.equal(await mcCommand("watch", ["list"], l.env, { out: (s) => void (o.out += s), err: (s) => void (o.err += s) }), 0, o.err);
  assert.equal(o.out, "No active watches. align watch list --all shows the ones that ended.\n");
  assertNoShimRun();
});

test("the real CLI never creates the workspace home: add from a pipe writes an agent's watch to the supervision home only", (t) => {
  const l = lab(t);
  const workspace = path.join(l.home, ".align");
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: l.home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "watch", ...args], { env, encoding: "utf8", timeout: 60_000, cwd: l.cwd });
  const list = run("list");
  assert.deepEqual([list.status, list.stdout, list.stderr], [0, "No active watches. align watch list --all shows the ones that ended.\n", ""]);
  const cancel = run("cancel", "wt_0000000000000000");
  assert.deepEqual([cancel.status, cancel.stdout, cancel.stderr], [1, "", "align: No watch wt_0000000000000000.\n"]);
  const bad = run("add", "--pid", "0");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^align: --pid takes a process id from 1 to 4194304 \(got 0\)\.\n\nusage: align watch add /);
  assert.equal(fs.existsSync(l.sup), false, "nothing so far created the supervision home either");
  assert.equal(fs.existsSync(workspace), false);

  // A pipe is not a person's terminal, so this is an agent's watch.
  const add = run("add", "--pid", String(process.pid), "--label", "synthetic child run");
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^Watching: synthetic child run \(wt_[a-f0-9]{16}\), checked every 15 seconds until \d{4}-\d\d-\d\d \d\d:\d\d UTC\.\n/);
  const rows = l.rows();
  assert.deepEqual(rows.map((w) => [w.kind, w.created_by, w.label, JSON.parse(w.target_json).pid]), [["pid", "agent_cli", "synthetic child run", process.pid]]);
  const json = run("list", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual((JSON.parse(json.stdout) as { watch_id: string }[]).map((w) => w.watch_id), [rows[0].watch_id]);
  assert.equal(fs.existsSync(workspace), false, "the workspace home is never created");
  assert.deepEqual(fs.readdirSync(l.home).sort(), [".align-local", "code"]);
  assertNoShimRun();
});
