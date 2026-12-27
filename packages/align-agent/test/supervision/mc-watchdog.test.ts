// The zero-token watchdog worker (workers/watchdog.ts, PLAN PR 5 task 5): local watches, expiry, the cap of 50 local
// rows a pass, GitHub probes behind a fake, the notices it queues from the ledger, the failover step, the notification
// drain (the Slack rows of PR 5 task 9 included, behind a fake Slack), the reload of the remote settings and the
// scheduler. Every repository, folder, session, mission, process id, pull request, model name, log line, Slack token,
// workspace, channel and user in this file is SYNTHETIC. The clock is injected (MC_T0), folders are temporary, the
// daemon's timers are a stand-in (fakeDaemon) and the only doors to the outside are fake ports, so nothing here waits
// on a wall clock, starts a program or opens a connection. Asserts are on counts and states, never on elapsed time.
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/supervision/db/open.ts";
import { pruneMissionControl, sweep } from "../../src/supervision/engine/compactor.ts";
import { clearDispatchMemory } from "../../src/supervision/engine/dispatch.ts";
import { autoFailoverConfirmed, failoverAutoBinding, setAutoFailover, type FailoverDispatch } from "../../src/supervision/engine/failover.ts";
import { callOff, callOn, localMinutes, setQuietHours } from "../../src/supervision/engine/fleet.ts";
import { ingestEvent, markIdle, recordAssistantSummary } from "../../src/supervision/engine/ingest.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { DESKTOP_MAX_PER_HOUR, enqueueNotification, statusFile, type NotifyInput } from "../../src/supervision/engine/notify.ts";
import { writeResourcesSnapshot } from "../../src/supervision/engine/resources.ts";
import { AGENT_SLACK_REFUSED, CMD_EXIT_UNSUPPORTED, GITHUB_POLL_MS, LOCAL_POLL_MS, WatchError, addWatch, cancelWatch, type WatchRow } from "../../src/supervision/engine/watches.ts";
import { DaemonRemoteUrlRegistry } from "../../src/supervision/daemon.ts";
import { bindConfirmation, recordConfirmation, revokeBoundConfirmations, revokeBoundConfirmationsWithPrefix } from "../../src/supervision/engine/confirm.ts";
import { SLACK_CONFIG_NOT_PRIVATE_TEXT, SLACK_SETUP_UNCONFIRMED_TEXT, remoteEscalateBinding, remoteEscalateRequest, slackConfigFile, writeSlackConfig, type SlackConfig } from "../../src/supervision/remote/config.ts";
import { APPROVERS_CHANGED_TITLE, REMOTE_ESCALATE_STARTED_TEXT, SETUP_UNCONFIRMED_BODY, SETUP_UNCONFIRMED_TITLE, SLACK_WENT_OFF_BODY, SLACK_WENT_OFF_TITLE, remoteEscalateActionId } from "../../src/supervision/remote/remote-text.ts";
import { APP_TOKEN_REJECTED_TEXT, slackFactory, slackTransport } from "../../src/supervision/remote/slack.ts";
import type { RemoteSet, RemoteTransportFactory } from "../../src/supervision/remote/transport.ts";
import { GH_PAGES_MAX, ghPort } from "../../src/supervision/platform/gh.ts";
import {
  AGENT_REGEX_TEXT, AGENT_WATCH_TITLE, APPROVAL_NOTICE_BODY, APPROVAL_NOTICE_TITLE, BAD_TARGET_TEXT, DISK_LOW_TEXT, DRAIN_INTERVAL_MS, ESCALATION_CURSOR_KEY, FILE_REFUSED_ONCE_TEXT, FILE_REFUSED_TEXT,
  GITHUB_CALLS_PER_MIN_MAX, GITHUB_OFF_TEXT, LINE_MAX_CHARS, LOCAL_MAX_PER_PASS, MISMATCH_CURSOR_KEY, PROBES_IN_FLIGHT_MAX, REMOTE_APPROVERS_KEY, REMOTE_RELOAD_MS, TAIL_MAX_BYTES, UNSAFE_PATTERN_TEXT,
  REMOTE_SETUP_GRACE_MS, WATCHDOG_INTERVAL_MS, drainNotifications, newWatchdogState, realMissionControlPorts, reloadRemote, remoteSetupConfirmed, startMissionControl, watchdogPass,
  type MissionControlCtx, type MissionControlPorts, type PassReport, type WatchdogState,
} from "../../src/supervision/workers/watchdog.ts";
import { fakeDaemon, fakeGithub, fakeKill, fakeNotify, fakePorts, fakeWake, type FakeDaemon } from "./mc-support/fake-ports.ts";
import { autoFailoverOnAsPerson } from "./mc-support/approvals.ts";
import {
  APP_TOKEN, APPROVER, BOT_TOKEN, CHANNEL, FIRST_TS, TEAM, confirmSlackSetup, fakeSlack, pressEnvelope, readCard, slackConfig, slackSummary, textTypes, writeConfirmedSlack, type FakeSlack,
} from "./mc-support/fake-slack.ts";
import { FAKE_DEVICE_ID, MC_T0, fakeSignature, fakeVerifier, missionIdFor, seedEscalation, seedMission, seedPendingSend, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const T = MC_T0;
const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REPO = "octo-org/demo-repo";
const posixOnly = { skip: process.platform === "win32" ? "symlinks and hard links need extra rights on Windows (no Windows runner)" : false };

// The guard's fetch always throws. This counts the attempts, so the last test can say nothing even tried.
let fetchCalls = 0;
{
  const guard = globalThis.fetch;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    fetchCalls += 1;
    return guard(...args);
  }) as typeof fetch;
}

test.beforeEach(() => {
  clearMissionCaches();
  clearDispatchMemory();
});

interface Rig {
  db: Db;
  home: string;
  daemon: FakeDaemon;
  ports: MissionControlPorts;
  state: WatchdogState;
  pass(now: number): Promise<PassReport>;
  drain(now: number): Promise<{ sent: number; failed: number; suppressed: number }>;
}

/** A ledger in a temporary home, a stand-in daemon and ports with every outside door closed unless `ports` opens one. */
function rig(ports: Partial<MissionControlPorts> = {}, ctx: Partial<MissionControlCtx> = {}): Rig {
  const { db, home } = tmpDb();
  const daemon = fakeDaemon(db, home, ctx);
  const all = fakePorts(ports);
  const state = newWatchdogState();
  return {
    db, home, daemon, ports: all, state,
    pass: (now) => watchdogPass(daemon.ctx, all, state, now),
    drain: (now) => drainNotifications(daemon.ctx, all, state, now),
  };
}

/** The rig plus a temporary repository folder and one agent session working in it. */
function repoRig(ports: Partial<MissionControlPorts> = {}): Rig & { base: string; repo: string; session: string } {
  const r = rig(ports);
  const base = tmpDir("align-mc-watchdog-");
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, "logs"), { recursive: true });
  fs.mkdirSync(path.join(base, "elsewhere"), { recursive: true });
  const session = String(seedSession(r.db, { repo_root: repo, cwd: repo }).session_id);
  return { ...r, base, repo, session };
}

const watch = (db: Db, id: string): WatchRow => ({ ...(db.prepare("SELECT * FROM watches WHERE watch_id = ?").get(id) as unknown as WatchRow) });

interface Note { dedupe_key: string; source_type: string; severity: string; channel: string; status: string; title: string; body: string; error: string | null; ref: string | null; mission_id: string | null }
const notes = (db: Db, where = "1 = 1", ...args: (string | number)[]): Note[] =>
  (db.prepare(`SELECT dedupe_key, source_type, severity, channel, status, title, body, error, ref, mission_id FROM notifications WHERE ${where} ORDER BY created_at, rowid`).all(...args) as unknown as Note[])
    .map((n) => ({ ...n }));
/** channel -> status (with the reason of a suppressed row) for one dedupe key. */
const statusOf = (db: Db, key: string): Record<string, string> =>
  Object.fromEntries(notes(db, "dedupe_key = ?", key).map((n) => [n.channel, n.status === "suppressed" ? `suppressed:${n.error}` : n.status]));
const count = (db: Db, sql: string, ...args: (string | number)[]): number => Number((db.prepare(sql).get(...args) as { n: number }).n);
const meta = (db: Db, key: string): string | null => (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
const noDashes = (s: string): boolean => !/[\u2014\u2013]/.test(s);
/** [length, position] of one recorded fs.readSync(fd, buffer, offset, length, position) call. */
const readArgs = (call: { arguments: unknown }): unknown[] => (call.arguments as unknown[]).slice(3);

/** A watches row written straight into the table, the way no surface writes one (addWatch refuses these). */
function rawWatch(db: Db, over: Record<string, string | number | null>): string {
  const row: Record<string, string | number | null> = {
    watch_id: `wt_${String(over.watch_id ?? "0").padStart(16, "0")}`, kind: "pid", label: "Synthetic watch", target_json: "{}", created_by: "human_cli",
    poll_interval_ms: LOCAL_POLL_MS, created_at: T, expires_at: T + DAY, ...over,
  };
  row.watch_id = String(row.watch_id).startsWith("wt_") ? row.watch_id : `wt_${String(row.watch_id).padStart(16, "0")}`;
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO watches (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  return String(row.watch_id);
}

// ---- local watches --------------------------------------------------------------------------------------------------

test("pid: a process that has exited triggers its watch once with one notice; a running one and one owned by someone else stay", async () => {
  const kill = fakeKill({ denied: [77] });
  const r = rig({ kill });
  const w = addWatch(r.db, { kind: "pid", target: { pid: 4242 }, created_by: "human_cli" }, T);
  const other = addWatch(r.db, { kind: "pid", target: { pid: 77 }, created_by: "human_cli" }, T);
  let rep = await r.pass(T + SEC);
  assert.equal(rep.local_checked, 2);
  assert.equal(rep.triggered, 0);
  assert.equal(rep.slices, 1, "two cheap checks fit in one stretch of work");
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", "Process 4242 is running."]);
  assert.equal(watch(r.db, other.watch_id).last_state_summary, "Process 77 is running.", "EPERM means the process exists");
  assert.deepEqual(kill.calls, [4242, 77]);

  kill.gone.add(4242);
  rep = await r.pass(T + 2 * SEC);
  assert.equal(rep.local_checked, 0, "not due again for 15 seconds");
  assert.equal(kill.calls.length, 2);
  rep = await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.equal(rep.triggered, 1);
  const row = watch(r.db, w.watch_id);
  assert.deepEqual([row.status, row.trigger_reason, row.triggered_at], ["triggered", "Process 4242 has exited.", T + SEC + LOCAL_POLL_MS]);
  const sent = notes(r.db);
  assert.deepEqual(sent.map((n) => [n.dedupe_key, n.source_type, n.severity, n.channel, n.title, n.body]), [
    [`wt:${w.watch_id}:exited`, "watch", "medium", "desktop", "Process 4242", "Process 4242 has exited."],
    [`wt:${w.watch_id}:exited`, "watch", "medium", "terminal", "Process 4242", "Process 4242 has exited."],
  ]);
  assert.equal(watch(r.db, other.watch_id).status, "active");
  // Later passes add nothing for a watch that is done.
  await r.pass(T + SEC + 3 * LOCAL_POLL_MS);
  assert.equal(notes(r.db).length, 2);
});

test("pid: the notice goes to the channels the watch names", async () => {
  const kill = fakeKill({ gone: [4242] });
  const r = rig({ kill });
  const w = addWatch(r.db, { kind: "pid", target: { pid: 4242 }, created_by: "human_cli", notify: ["terminal", "slack"], label: "Synthetic training run" }, T);
  await r.pass(T + SEC);
  assert.deepEqual(notes(r.db).map((n) => [n.channel, n.title]), [["terminal", "Synthetic training run"], ["slack", "Synthetic training run"]]);
  assert.equal(notes(r.db)[0].dedupe_key, `wt:${w.watch_id}:exited`);
});

test("pid: with no injected check the pass asks the system with signal 0, which sends nothing", async () => {
  // The real ports leave `kill` out. This test's own process is the one process that is certain to be running.
  const r = rig({ kill: undefined });
  const w = addWatch(r.db, { kind: "pid", target: { pid: process.pid }, created_by: "human_cli" }, T);
  const rep = await r.pass(T + SEC);
  assert.equal(rep.local_checked, 1);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", `Process ${process.pid} is running.`]);
  assert.equal(notes(r.db).length, 0);
});

test("file_mtime: new bytes trigger the watch; a file that appears or is removed does too; the notice carries no file text", async () => {
  const r = rig();
  const dir = tmpDir("align-mc-watchdog-");
  const file = path.join(dir, "out.log");
  fs.writeFileSync(file, "first synthetic line\n");
  const changed = addWatch(r.db, { kind: "file_mtime", target: { path: file }, created_by: "human_cli" }, T);
  const absent = addWatch(r.db, { kind: "file_mtime", target: { path: path.join(dir, "later.log") }, created_by: "human_cli" }, T);
  const doomed = path.join(dir, "doomed.log");
  fs.writeFileSync(doomed, "soon gone\n");
  const removed = addWatch(r.db, { kind: "file_mtime", target: { path: doomed }, created_by: "human_cli" }, T);

  await r.pass(T + SEC);
  for (const w of [changed, absent, removed]) assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", "No change yet."]);
  assert.equal(notes(r.db).length, 0);

  fs.appendFileSync(file, "second synthetic line\n");
  fs.writeFileSync(path.join(dir, "later.log"), "here now\n");
  fs.rmSync(doomed);
  const rep = await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.equal(rep.triggered, 3);
  assert.deepEqual([watch(r.db, changed.watch_id).status, watch(r.db, changed.watch_id).trigger_reason], ["triggered", "The file changed."]);
  assert.deepEqual([watch(r.db, absent.watch_id).status, watch(r.db, absent.watch_id).trigger_reason], ["triggered", "The file appeared."]);
  assert.deepEqual([watch(r.db, removed.watch_id).status, watch(r.db, removed.watch_id).trigger_reason], ["triggered", "The file was removed."]);
  const all = notes(r.db);
  assert.equal(all.length, 6, "desktop and terminal for each");
  assert.deepEqual([...new Set(all.map((n) => n.dedupe_key))], [changed, absent, removed].map((w) => `wt:${w.watch_id}:changed`));
  assert.ok(!/synthetic line|here now|soon gone/.test(JSON.stringify(all)), "no file text in a notice");
  assert.ok(!JSON.stringify(all).includes(dir), "no folder path in a notice");
});

test("file_regex contains: an agent's watch triggers on the appended text, says only matched, and reads only what was appended", async () => {
  const r = repoRig();
  const file = path.join(r.repo, "logs", "build.log");
  fs.writeFileSync(file, "step 1 ok\nstep 2 ok\n");
  const w = addWatch(r.db, { kind: "file_regex", target: { path: file, contains: "DONE" }, created_by: "agent_mcp", created_session_id: r.session }, T);
  const reads = mock.method(fs, "readSync");
  try {
    await r.pass(T + SEC);
    assert.equal(watch(r.db, w.watch_id).last_state_summary, "no match yet");
    assert.equal(reads.mock.callCount(), 1);
    assert.deepEqual(readArgs(reads.mock.calls[0]), [20, 0], "the whole short file, from its start");

    // Unchanged: the file is opened and checked, but nothing is read.
    await r.pass(T + SEC + LOCAL_POLL_MS);
    assert.equal(reads.mock.callCount(), 1);

    // Appended without the text: only the new bytes are read.
    fs.appendFileSync(file, "step 3 ok\n");
    await r.pass(T + SEC + 2 * LOCAL_POLL_MS);
    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(readArgs(reads.mock.calls[1]), [10, 20], "10 bytes from offset 20");
    assert.equal(watch(r.db, w.watch_id).status, "active");

    // An unfinished last line is read again once it has grown.
    fs.appendFileSync(file, "deploy password=synthetic-value-123 DO");
    await r.pass(T + SEC + 3 * LOCAL_POLL_MS);
    assert.equal(watch(r.db, w.watch_id).status, "active");
    fs.appendFileSync(file, "NE\n");
    const rep = await r.pass(T + SEC + 4 * LOCAL_POLL_MS);
    assert.equal(rep.triggered, 1);
    assert.deepEqual(readArgs(reads.mock.calls[3]), [41, 30], "from the start of the unfinished line");
  } finally {
    reads.mock.restore();
  }
  const row = watch(r.db, w.watch_id);
  assert.deepEqual([row.status, row.last_state_summary, row.trigger_reason], ["triggered", "matched", "The text was found in the file."]);
  const all = notes(r.db);
  assert.deepEqual(all.map((n) => [n.dedupe_key, n.title, n.body]), [
    [`wt:${w.watch_id}:matched`, AGENT_WATCH_TITLE, 'The agent named it "Text in build.log". The text was found in the file.'],
    [`wt:${w.watch_id}:matched`, AGENT_WATCH_TITLE, 'The agent named it "Text in build.log". The text was found in the file.'],
  ]);
  assert.ok(!/synthetic-value-123|password|deploy|step \d/.test(JSON.stringify([all, row])), "no file text in the row or the notices");
});

test("file_regex: only the last 64 KB of a file is read, and text that lies across a 4 KB cut of a long line is still found", async () => {
  const r = rig();
  const dir = tmpDir("align-mc-watchdog-");
  // The text sits before the tail of a large file: it is never read.
  const big = path.join(dir, "big.log");
  fs.writeFileSync(big, `DONE\n${"x".repeat(TAIL_MAX_BYTES + 5_000)}\n`);
  const early = addWatch(r.db, { kind: "file_regex", target: { path: big, contains: "DONE" }, created_by: "human_cli" }, T);
  // A 200 character literal placed across the first cut of a 9,000 character line.
  const needle = `needle-${"n".repeat(193)}`;
  assert.equal(needle.length, 200);
  const long = path.join(dir, "long.log");
  fs.writeFileSync(long, `${"a".repeat(LINE_MAX_CHARS - 96)}${needle}${"b".repeat(5_000)}\n`);
  const across = addWatch(r.db, { kind: "file_regex", target: { path: long, contains: needle }, created_by: "human_cli" }, T);
  const reads = mock.method(fs, "readSync");
  try {
    await r.pass(T + SEC);
    const sizes = reads.mock.calls.map((c) => Number((c.arguments as unknown[])[3]));
    assert.ok(sizes.length >= 2 && sizes.every((n) => n <= TAIL_MAX_BYTES), "no read is larger than the tail");
    assert.ok(sizes.includes(TAIL_MAX_BYTES), "the large file is read from 64 KB before its end");
  } finally {
    reads.mock.restore();
  }
  assert.deepEqual([watch(r.db, early.watch_id).status, watch(r.db, early.watch_id).last_state_summary], ["active", "no match yet"]);
  assert.deepEqual([watch(r.db, across.watch_id).status, watch(r.db, across.watch_id).last_state_summary], ["triggered", "matched"]);
  // Once the text is appended, the large file's watch fires too.
  fs.appendFileSync(big, "all DONE now\n");
  await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.equal(watch(r.db, early.watch_id).status, "triggered");
});

test("file_regex pattern: a person's pattern is matched one long line per stretch of work, and fires on a matching line", async () => {
  const r = rig();
  const dir = tmpDir("align-mc-watchdog-");
  const file = path.join(dir, "run.log");
  const longLines = [1, 2, 3, 4, 5, 6].map((n) => `${"z".repeat(300)} synthetic line ${n}`);
  fs.writeFileSync(file, `${longLines.join("\n")}\n`);
  const w = addWatch(r.db, { kind: "file_regex", target: { path: file, regex: "ERROR: .*timeout" }, created_by: "human_cli" }, T);
  let rep = await r.pass(T + SEC);
  assert.equal(rep.local_checked, 1);
  assert.ok(rep.slices >= longLines.length, `six long lines take at least six stretches of work, got ${rep.slices}`);
  assert.equal(watch(r.db, w.watch_id).last_state_summary, "no match yet");
  fs.appendFileSync(file, "ERROR: upstream timeout after 30 s (synthetic)\n");
  rep = await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.equal(rep.triggered, 1);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["triggered", "matched"]);
  assert.ok(!/upstream|synthetic line/.test(JSON.stringify(notes(r.db))));
});

test("file_regex rows written straight into the table: an agent's pattern and an unsafe pattern fail the watch; a broken target does too", async () => {
  const r = repoRig();
  const file = path.join(r.repo, "logs", "build.log");
  fs.writeFileSync(file, "aaaaaaaaaaaaaaaaaaaaaaaa!\n");
  const agent = rawWatch(r.db, { watch_id: "a1", kind: "file_regex", created_by: "agent_mcp", created_session_id: r.session, repo_root: r.repo, target_json: JSON.stringify({ path: file, regex: "a+" }) });
  const unsafe = rawWatch(r.db, { watch_id: "a2", kind: "file_regex", target_json: JSON.stringify({ path: file, regex: "(a+)+$" }) });
  const broken = rawWatch(r.db, { watch_id: "a3", kind: "file_regex", target_json: "not json" });
  const empty = rawWatch(r.db, { watch_id: "a4", kind: "file_regex", target_json: JSON.stringify({ path: file }) });
  const good = addWatch(r.db, { kind: "pid", target: { pid: 4242 }, created_by: "human_cli" }, T);
  const rep = await r.pass(T + SEC);
  assert.equal(rep.failed, 4);
  assert.deepEqual([watch(r.db, agent).status, watch(r.db, agent).trigger_reason], ["failed", AGENT_REGEX_TEXT]);
  assert.deepEqual([watch(r.db, unsafe).status, watch(r.db, unsafe).trigger_reason], ["failed", UNSAFE_PATTERN_TEXT]);
  assert.deepEqual([watch(r.db, broken).status, watch(r.db, broken).trigger_reason], ["failed", BAD_TARGET_TEXT]);
  assert.deepEqual([watch(r.db, empty).status, watch(r.db, empty).trigger_reason], ["failed", BAD_TARGET_TEXT]);
  assert.equal(watch(r.db, good.watch_id).last_state_summary, "Process 4242 is running.", "the rows after a bad one are still checked");
  const named = (text: string): string => `The agent named it "Synthetic watch". ${text}`;
  assert.deepEqual(notes(r.db, "channel = 'terminal'").map((n) => [n.severity, n.body]).sort(), [["low", named(AGENT_REGEX_TEXT)], ["low", BAD_TARGET_TEXT], ["low", BAD_TARGET_TEXT], ["low", UNSAFE_PATTERN_TEXT]].sort());
});

test("an agent's file watch whose path now leads outside its repository: one more look, then the watch fails with a fixed sentence and no file text", posixOnly, async () => {
  const r = repoRig();
  const outside = path.join(r.base, "elsewhere", "private.txt");
  fs.writeFileSync(outside, "TOP-SECRET-SYNTHETIC DONE\n");
  const file = path.join(r.repo, "logs", "build.log");
  fs.writeFileSync(file, "ok so far\n");
  const w = addWatch(r.db, { kind: "file_regex", target: { path: file, contains: "DONE" }, created_by: "agent_mcp", created_session_id: r.session }, T);
  await r.pass(T + SEC);
  assert.equal(watch(r.db, w.watch_id).last_state_summary, "no match yet");

  fs.rmSync(file);
  fs.symlinkSync(outside, file);
  let rep = await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.deepEqual([rep.triggered, rep.failed], [0, 0]);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", FILE_REFUSED_ONCE_TEXT]);
  assert.equal(notes(r.db).length, 0);

  rep = await r.pass(T + SEC + 2 * LOCAL_POLL_MS);
  assert.equal(rep.failed, 1);
  const row = watch(r.db, w.watch_id);
  assert.deepEqual([row.status, row.trigger_reason], ["failed", FILE_REFUSED_TEXT]);
  const all = notes(r.db);
  const refusedBody = `The agent named it "Text in build.log". ${FILE_REFUSED_TEXT}`;
  assert.deepEqual(all.map((n) => [n.dedupe_key, n.severity, n.body]), [[`wt:${w.watch_id}:failed`, "low", refusedBody], [`wt:${w.watch_id}:failed`, "low", refusedBody]]);
  assert.ok(!/TOP-SECRET|private\.txt|elsewhere/.test(JSON.stringify([all, row.last_state_summary, row.trigger_reason])), "nothing about the other file");
  assert.equal(row.last_state_summary === "matched", false, "the text in the other file was never matched");
});

test("an agent's file watch refused once and readable again keeps going, and file_mtime keeps its baseline through the refusal", posixOnly, async () => {
  const r = repoRig();
  const file = path.join(r.repo, "logs", "state.json");
  fs.writeFileSync(file, "{\"n\":1}\n");
  const w = addWatch(r.db, { kind: "file_mtime", target: { path: file }, created_by: "agent_cli", created_session_id: r.session }, T);
  const baseline = watch(r.db, w.watch_id).last_state_hash;
  assert.match(String(baseline), /^\d+(\.\d+)?:8$/);
  // A second name for the same file: refused while it exists (the hard-link rule of engine/watches.ts).
  const twin = path.join(r.repo, "logs", "twin.json");
  fs.linkSync(file, twin);
  await r.pass(T + SEC);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary, watch(r.db, w.watch_id).last_state_hash], ["active", FILE_REFUSED_ONCE_TEXT, baseline]);
  fs.rmSync(twin);
  await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", "No change yet."], "the file itself did not change");
  // One refusal later on is again only one strike.
  fs.linkSync(file, twin);
  await r.pass(T + SEC + 2 * LOCAL_POLL_MS);
  assert.equal(watch(r.db, w.watch_id).status, "active");
  fs.rmSync(twin);
  fs.appendFileSync(file, "{\"n\":2}\n");
  const rep = await r.pass(T + SEC + 3 * LOCAL_POLL_MS);
  assert.equal(rep.triggered, 1);
  assert.equal(watch(r.db, w.watch_id).trigger_reason, "The file changed.");
});

test("session_done: an active session that goes idle triggers on the next pass; one that stopped before the watch waits for a new turn", async () => {
  const r = rig();
  const busy = String(seedSession(r.db, { status: "active", started_at: T - HOUR, last_active_at: T - MIN }).session_id);
  const stopped = String(seedSession(r.db, { status: "idle", started_at: T - HOUR, last_active_at: T - 10 * MIN, idle_since: T - 10 * MIN }).session_id);
  const tailed = String(seedSession(r.db, { status: "active", capture_tier: "watcher", started_at: T - HOUR, last_active_at: T - MIN }).session_id);
  const w = addWatch(r.db, { kind: "session_done", target: { session_id: busy }, created_by: "human_cli" }, T);
  const old = addWatch(r.db, { kind: "session_done", target: { session_id: stopped }, created_by: "human_cli" }, T);
  const quiet = addWatch(r.db, { kind: "session_done", target: { session_id: tailed }, created_by: "human_cli" }, T);
  await r.pass(T + SEC);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", "The session is still working."]);
  assert.deepEqual([watch(r.db, old.watch_id).status, watch(r.db, old.watch_id).last_state_summary], ["active", "Waiting for the session to finish a turn."]);

  markIdle(r.db, busy, T + 5 * SEC);
  // A session Align only reads from its transcript: it answered after the watch was added.
  r.db.prepare("UPDATE sessions SET last_assistant_at = ?, last_active_at = ? WHERE session_id = ?").run(T + 10 * SEC, T + 10 * SEC, tailed);
  const rep = await r.pass(T + SEC + LOCAL_POLL_MS);
  assert.equal(rep.triggered, 1);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).trigger_reason], ["triggered", "The session finished its turn."]);
  assert.equal(watch(r.db, old.watch_id).status, "active");
  assert.equal(watch(r.db, quiet.watch_id).status, "active", "its last answer is only seconds old");
  assert.deepEqual(notes(r.db, "channel = 'desktop'").map((n) => n.body), ["The session finished its turn."]);

  // Two quiet minutes after that answer, the transcript-only session counts as finished.
  await r.pass(T + 10 * SEC + 119 * SEC);
  assert.equal(watch(r.db, quiet.watch_id).status, "active");
  await r.pass(T + 10 * SEC + 2 * MIN + 16 * SEC);
  assert.equal(watch(r.db, quiet.watch_id).status, "triggered");
  // The session that had stopped earlier works again and stops: its watch fires then.
  r.db.prepare("UPDATE sessions SET status = 'active', idle_since = NULL, last_active_at = ? WHERE session_id = ?").run(T + 3 * MIN, stopped);
  markIdle(r.db, stopped, T + 4 * MIN);
  await r.pass(T + 5 * MIN);
  assert.equal(watch(r.db, old.watch_id).status, "triggered");
});

test("session_done: a session with hooks inside a long tool call, or at a permission prompt, is not finished however quiet it is", async () => {
  const r = rig();
  const NARRATION = "I will run the whole synthetic test suite now and read the failures one by one before changing anything else in the relay module. ".padEnd(170, "x");
  // Claude Code with hooks (capture tier native), working. The watch is added, then the agent says what it will do
  // (the tailer stores that text for hooked sessions too) and starts `npm test`, which runs for three minutes.
  const hooked = String(seedSession(r.db, { harness: "claude-code", status: "active", capture_tier: "native", started_at: T - HOUR, last_active_at: T - MIN }).session_id);
  const w = addWatch(r.db, { kind: "session_done", target: { session_id: hooked }, created_by: "human_cli" }, T);
  assert.equal(recordAssistantSummary(r.db, hooked, NARRATION, T + 10 * SEC, false), true, "narration of 120 characters or more is stored");
  ingestEvent(r.db, { ts: T + 11 * SEC, session_id: hooked, harness: "claude-code", capture_tier: "native", kind: "shell", target: "npm test", status: "started", call_id: "call_synthetic_long_test" }, T + 11 * SEC);
  const s0 = r.db.prepare("SELECT status, idle_since, last_assistant_at, (SELECT COUNT(*) FROM open_calls o WHERE o.session_id = sessions.session_id) AS open FROM sessions WHERE session_id = ?").get(hooked) as Record<string, unknown>;
  assert.deepEqual({ ...s0 }, { status: "active", idle_since: null, last_assistant_at: T + 10 * SEC, open: 1 });
  for (const at of [T + MIN, T + 2 * MIN + 12 * SEC, T + 3 * MIN, T + 10 * MIN]) {
    await r.pass(at);
    assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", "The session is still working."], `at +${(at - T) / SEC} s`);
  }
  assert.equal(notes(r.db).length, 0);
  // The call ends and the agent goes on to a permission prompt: no hook fires while it waits, and no call is open.
  ingestEvent(r.db, { ts: T + 10 * MIN + SEC, session_id: hooked, harness: "claude-code", capture_tier: "native", kind: "shell", target: "npm test", status: "ok", exit_code: 0, call_id: "call_synthetic_long_test" }, T + 10 * MIN + SEC);
  assert.equal(recordAssistantSummary(r.db, hooked, NARRATION.replace("run", "rerun"), T + 10 * MIN + 2 * SEC, false), true);
  await r.pass(T + 15 * MIN);
  assert.equal(watch(r.db, w.watch_id).status, "active", "quiet for five minutes after text, with hooks: still not finished");
  // Its Stop hook marks it idle: that is the end of the turn.
  markIdle(r.db, hooked, T + 16 * MIN);
  await r.pass(T + 16 * MIN + 20 * SEC);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).trigger_reason], ["triggered", "The session finished its turn."]);
  assert.equal(notes(r.db, "channel = 'desktop'").length, 1);
});

test("session_done: the housekeeping sweep that idles a session after 30 quiet minutes is not the end of a hooked session's turn, with a call open or at a permission prompt", async () => {
  const r = rig();
  const open = (session_id: string): number => count(r.db, "SELECT COUNT(*) AS n FROM open_calls WHERE session_id = ?", session_id);
  const row = (session_id: string): Record<string, unknown> => ({ ...(r.db.prepare("SELECT status, idle_since FROM sessions WHERE session_id = ?").get(session_id) as Record<string, unknown>) });
  const hooked = (): string => String(seedSession(r.db, { harness: "claude-code", status: "active", capture_tier: "native", started_at: T - HOUR, last_active_at: T - MIN }).session_id);
  const add = (session_id: string): string => addWatch(r.db, { kind: "session_done", target: { session_id }, created_by: "human_cli", ttl_ms: 6 * HOUR }, T).watch_id;
  // a: a shell call that runs for more than half an hour (a long test run, a build).
  const a = hooked(), wa = add(a);
  ingestEvent(r.db, { ts: T + 11 * SEC, session_id: a, harness: "claude-code", capture_tier: "native", kind: "shell", target: "npm run synthetic-long-build", status: "started", call_id: "call_synthetic_half_hour" }, T + 11 * SEC);
  // b: the agent asked for a permission and the person is away: no hook fires, and no call is open.
  const b = hooked(), wb = add(b);
  ingestEvent(r.db, { ts: T + 12 * SEC, session_id: b, harness: "claude-code", capture_tier: "native", kind: "file_read", target: "/synthetic/repo/relay.ts", status: "ok", call_id: "call_synthetic_read" }, T + 12 * SEC);
  await r.pass(T + 20 * MIN);
  assert.deepEqual([wa, wb].map((id) => watch(r.db, id).status), ["active", "active"]);
  // align-d's sweep runs every 30 seconds and idles both: neither has had an event for 30 minutes.
  const swept = sweep(r.db, T + 31 * MIN);
  assert.equal(swept.idled, 2);
  assert.deepEqual([row(a), open(a)], [{ status: "idle", idle_since: T + 31 * MIN }, 1], "idle by the sweep, its call still open");
  assert.deepEqual([row(b), open(b)], [{ status: "idle", idle_since: T + 31 * MIN }, 0]);
  for (const at of [T + 31 * MIN + 20 * SEC, T + 45 * MIN, T + 2 * HOUR]) {
    await r.pass(at);
    assert.deepEqual([watch(r.db, wa).status, watch(r.db, wa).last_state_summary], ["active", "The session is still working."], `a at +${(at - T) / MIN} min`);
    assert.deepEqual([watch(r.db, wb).status, watch(r.db, wb).last_state_summary], ["active", "Waiting for the session to finish a turn."], `b at +${(at - T) / MIN} min`);
  }
  assert.equal(notes(r.db).length, 0, "nobody was told a turn finished");
  // A restart of align-d clears the open calls of idle sessions (db/open.ts): the sweep's stamp alone still says nothing.
  r.db.prepare("DELETE FROM open_calls WHERE session_id = ?").run(a);
  await r.pass(T + 2 * HOUR + MIN);
  assert.equal(watch(r.db, wa).status, "active");
  // The call ends and the turn does too: the Stop hook records the stop as the newest activity and marks the session idle.
  const end = T + 2 * HOUR + 5 * MIN;
  ingestEvent(r.db, { ts: end, session_id: a, harness: "claude-code", capture_tier: "native", kind: "shell", target: "npm run synthetic-long-build", status: "ok", exit_code: 0, call_id: "call_synthetic_half_hour" }, end);
  assert.equal(row(a).status, "active", "the hook event brought the swept session back");
  markIdle(r.db, a, end + SEC);
  await r.pass(end + 20 * SEC);
  assert.deepEqual([watch(r.db, wa).status, watch(r.db, wa).trigger_reason], ["triggered", "The session finished its turn."]);
  assert.equal(watch(r.db, wb).status, "active", "the one at the prompt still waits for its person");
  assert.equal(notes(r.db, "channel = 'desktop'").length, 1);

  // A session Align only reads from its transcript has no Stop hook: swept with a call open it is still working, and
  // swept with none open it is taken as stopped.
  const tailed = (): string => String(seedSession(r.db, { harness: "codex", status: "active", capture_tier: "watcher", started_at: end, last_active_at: end }).session_id);
  const later = (session_id: string): string => addWatch(r.db, { kind: "session_done", target: { session_id }, created_by: "human_cli", ttl_ms: 6 * HOUR }, end).watch_id;
  const c = tailed(), wc = later(c);
  ingestEvent(r.db, { ts: end + SEC, session_id: c, harness: "codex", capture_tier: "watcher", kind: "shell", target: "npm run synthetic-long-build", status: "started", call_id: "call_synthetic_tailed_long" }, end + SEC);
  const d = tailed(), wd = later(d);
  sweep(r.db, end + 31 * MIN);
  assert.deepEqual([row(c).status, open(c), row(d).status], ["idle", 1, "idle"]);
  await r.pass(end + 32 * MIN);
  assert.deepEqual([watch(r.db, wc).status, watch(r.db, wd).status], ["active", "triggered"]);
});

test("session_done: a transcript-only session is finished two minutes after a reply that nothing followed, never after narration before a tool call", async () => {
  const r = rig();
  const TEXT = "Here is the synthetic summary of what changed in the relay module and which checks passed after the last edit was made. ".padEnd(160, "x");
  const tailed = (): string => String(seedSession(r.db, { harness: "codex", status: "active", capture_tier: "watcher", started_at: T - HOUR, last_active_at: T - MIN }).session_id);
  const add = (session_id: string): string => addWatch(r.db, { kind: "session_done", target: { session_id }, created_by: "human_cli" }, T).watch_id;
  const call = (session_id: string, status: string, at: number): void => {
    ingestEvent(r.db, { ts: at, session_id, harness: "codex", capture_tier: "watcher", kind: "shell", target: "npm test", status, call_id: "call_synthetic_tailed", ...(status === "started" ? {} : { exit_code: 0 }) }, at);
  };
  // a: narration, then a tool call that is still running.
  const a = tailed(), wa = add(a);
  recordAssistantSummary(r.db, a, TEXT, T + 10 * SEC, false);
  call(a, "started", T + 11 * SEC);
  // b: narration, then a tool call that ended; the model has said nothing since.
  const b = tailed(), wb = add(b);
  recordAssistantSummary(r.db, b, TEXT, T + 10 * SEC, false);
  call(b, "started", T + 11 * SEC);
  call(b, "unconfirmed", T + 20 * SEC);
  // c: a reply and nothing after it.
  const c = tailed(), wc = add(c);
  recordAssistantSummary(r.db, c, TEXT, T + 10 * SEC, true);
  // d: a reply written before the watch was added.
  const d = tailed(), wd = add(d);
  r.db.prepare("UPDATE sessions SET last_assistant_at = ?, last_active_at = ? WHERE session_id = ?").run(T - 30 * SEC, T - 30 * SEC, d);
  // e and f: the text and the start of a ten minute call come in one transcript message, so both carry the same time
  // (the tailer takes both from the line's timestamp). Then the text is as new as the newest activity, and only the
  // open call says the session is still working. Once in each order of reading.
  const e = tailed(), we = add(e);
  recordAssistantSummary(r.db, e, TEXT, T + 10 * SEC, false);
  ingestEvent(r.db, { ts: T + 10 * SEC, session_id: e, harness: "codex", capture_tier: "watcher", kind: "shell", target: "npm test", status: "started", call_id: "call_synthetic_same_time_e" }, T + 10 * SEC);
  const f = tailed(), wf = add(f);
  ingestEvent(r.db, { ts: T + 10 * SEC, session_id: f, harness: "codex", capture_tier: "watcher", kind: "shell", target: "npm test", status: "started", call_id: "call_synthetic_same_time_f" }, T + 10 * SEC);
  recordAssistantSummary(r.db, f, TEXT, T + 10 * SEC, false);
  for (const id of [e, f]) {
    const times = { ...(r.db.prepare("SELECT last_assistant_at, last_active_at, (SELECT COUNT(*) FROM open_calls o WHERE o.session_id = sessions.session_id) AS open FROM sessions WHERE session_id = ?").get(id) as Record<string, unknown>) };
    assert.deepEqual(times, { last_assistant_at: T + 10 * SEC, last_active_at: T + 10 * SEC, open: 1 }, "equal times: the open call is the only sign of work");
  }

  await r.pass(T + 10 * SEC + 119 * SEC);
  assert.deepEqual([wa, wb, wc, wd].map((id) => watch(r.db, id).status), ["active", "active", "active", "active"], "one second short of two minutes");
  await r.pass(T + 10 * SEC + 2 * MIN + 16 * SEC);
  assert.deepEqual([wa, wb, wc, wd].map((id) => watch(r.db, id).status), ["active", "active", "triggered", "active"]);
  assert.deepEqual([we, wf].map((id) => [watch(r.db, id).status, watch(r.db, id).last_state_summary]), Array(2).fill(["active", "The session is still working."]), "a call that started with the text is still running");
  await r.pass(T + 20 * MIN);
  assert.deepEqual([wa, wb, wd].map((id) => watch(r.db, id).status), ["active", "active", "active"], "still only narration, a call, or an old reply");
  assert.deepEqual([we, wf].map((id) => watch(r.db, id).status), ["active", "active"]);
  // b says its last word after the call: two quiet minutes later it is finished.
  recordAssistantSummary(r.db, b, TEXT.replace("Here is", "This is"), T + 21 * MIN, true);
  await r.pass(T + 22 * MIN);
  assert.equal(watch(r.db, wb).status, "active");
  await r.pass(T + 23 * MIN + 16 * SEC);
  assert.equal(watch(r.db, wb).status, "triggered");
});

test("session_idle: no activity for the watch's minutes triggers it, and a session that is idle already is given the same minutes", async () => {
  const r = rig();
  const now = T + HOUR;
  const quiet = String(seedSession(r.db, { status: "active", last_active_at: now - 11 * MIN }).session_id);
  const recent = String(seedSession(r.db, { status: "active", last_active_at: now - 9 * MIN }).session_id);
  // Its turn ended a minute ago (the Stop hook's stamp): idle, and not yet idle for ten minutes.
  const idle = String(seedSession(r.db, { status: "idle", last_active_at: now - MIN, idle_since: now - MIN }).session_id);
  const longIdle = String(seedSession(r.db, { status: "idle", last_active_at: now - 12 * MIN, idle_since: now - 12 * MIN }).session_id);
  const a = addWatch(r.db, { kind: "session_idle", target: { session_id: quiet, idle_minutes: 10 }, created_by: "human_cli" }, now - SEC);
  const b = addWatch(r.db, { kind: "session_idle", target: { session_id: recent, idle_minutes: 10 }, created_by: "human_cli" }, now - SEC);
  const c = addWatch(r.db, { kind: "session_idle", target: { session_id: idle, idle_minutes: 10 }, created_by: "human_cli" }, now - SEC);
  const d = addWatch(r.db, { kind: "session_idle", target: { session_id: longIdle, idle_minutes: 10 }, created_by: "human_cli" }, now - SEC);
  const rep = await r.pass(now);
  assert.equal(rep.triggered, 2);
  assert.deepEqual([watch(r.db, a.watch_id).status, watch(r.db, a.watch_id).trigger_reason], ["triggered", "The session has been quiet for 10 minutes."]);
  assert.deepEqual([watch(r.db, b.watch_id).status, watch(r.db, b.watch_id).last_state_summary], ["active", "The session is still active."]);
  assert.deepEqual([watch(r.db, c.watch_id).status, watch(r.db, c.watch_id).last_state_summary], ["active", "The session has been idle for less than 10 minutes."], "one idle minute is not ten");
  assert.deepEqual([watch(r.db, d.watch_id).status, watch(r.db, d.watch_id).trigger_reason], ["triggered", "The session has been idle for 10 minutes."]);
  // Two minutes later the second session has been quiet for 11 minutes; the idle one for three.
  await r.pass(now + 2 * MIN);
  assert.equal(watch(r.db, b.watch_id).status, "triggered");
  assert.equal(watch(r.db, c.watch_id).status, "active");
  // Nine minutes after its turn ended it still waits; at ten it fires, and says for how long.
  await r.pass(now + 8 * MIN + 59 * SEC);
  assert.equal(watch(r.db, c.watch_id).status, "active");
  await r.pass(now + 9 * MIN + 16 * SEC);
  assert.deepEqual([watch(r.db, c.watch_id).status, watch(r.db, c.watch_id).trigger_reason], ["triggered", "The session has been idle for 10 minutes."]);

  // The minutes asked for are the minutes waited: 60 for a session whose turn ended a second ago, and the sweep that
  // marks it idle at 30 minutes does not start the count again.
  const hour = String(seedSession(r.db, { status: "active", capture_tier: "watcher", last_active_at: now }).session_id);
  const e = addWatch(r.db, { kind: "session_idle", target: { session_id: hour, idle_minutes: 60 }, created_by: "human_cli", ttl_ms: 6 * HOUR }, now + SEC);
  await r.pass(now + 20 * MIN);
  assert.equal(watch(r.db, e.watch_id).status, "active");
  assert.equal(sweep(r.db, now + 31 * MIN).idled >= 1, true);
  await r.pass(now + 59 * MIN);
  assert.equal(watch(r.db, e.watch_id).status, "active", "idle by the sweep for 28 minutes, quiet for 59");
  await r.pass(now + 60 * MIN + 16 * SEC);
  assert.deepEqual([watch(r.db, e.watch_id).status, watch(r.db, e.watch_id).trigger_reason], ["triggered", "The session has been idle for 60 minutes."]);
});

test("expiry: a watch past its lifetime becomes expired, is not checked and sends no notice", async () => {
  const kill = fakeKill({ gone: [4242] });
  const r = rig({ kill });
  const w = addWatch(r.db, { kind: "pid", target: { pid: 4242 }, created_by: "human_cli", ttl_ms: MIN }, T);
  r.db.prepare("UPDATE watches SET last_checked_at = ? WHERE watch_id = ?").run(T, w.watch_id);
  assert.equal(watch(r.db, w.watch_id).expires_at, T + MIN);
  const rep = await r.pass(T + MIN);
  assert.deepEqual([rep.expired, rep.local_checked, rep.triggered], [1, 0, 0]);
  assert.equal(watch(r.db, w.watch_id).status, "expired");
  assert.deepEqual(kill.calls, []);
  assert.equal(notes(r.db).length, 0);
});

test("a cmd_exit row written straight into the table is failed with the fixed sentence and never run", async () => {
  const r = rig();
  const id = rawWatch(r.db, { watch_id: "c1", kind: "cmd_exit", label: "Synthetic command", target_json: JSON.stringify({ cmd: "echo synthetic-command-text" }) });
  const rep = await r.pass(T + SEC);
  assert.deepEqual([rep.failed, rep.local_checked], [1, 0], "it does not count as a local check");
  assert.equal(CMD_EXIT_UNSUPPORTED, "Command watches are not supported yet.");
  assert.deepEqual([watch(r.db, id).status, watch(r.db, id).trigger_reason], ["failed", CMD_EXIT_UNSUPPORTED]);
  const all = notes(r.db);
  assert.deepEqual(all.map((n) => [n.severity, n.body]), [["low", CMD_EXIT_UNSUPPORTED], ["low", CMD_EXIT_UNSUPPORTED]]);
  assert.ok(!JSON.stringify(all).includes("synthetic-command-text"));
  assertNoShimRun();
});

test("at most 50 local rows are checked in one pass: 200 due rows take four passes, oldest first", async () => {
  const kill = fakeKill();
  const r = rig({ kill });
  for (let i = 0; i < 200; i++) rawWatch(r.db, { watch_id: `wt_${i.toString(16).padStart(16, "0")}`, label: `Process ${1000 + i}`, target_json: JSON.stringify({ pid: 1000 + i }) });
  assert.equal(LOCAL_MAX_PER_PASS, 50);
  const seen: number[] = [];
  for (let n = 1; n <= 4; n++) {
    const rep = await r.pass(T + n * SEC);
    assert.equal(rep.local_checked, 50, `pass ${n}`);
    assert.equal(rep.local_deferred, 200 - 50 * n, `pass ${n} leaves the rest for later`);
    assert.equal(kill.calls.length, 50 * n);
    seen.push(count(r.db, "SELECT COUNT(*) AS n FROM watches WHERE last_checked_at IS NOT NULL"));
  }
  assert.deepEqual(seen, [50, 100, 150, 200]);
  assert.equal(new Set(kill.calls).size, 200, "every row was checked exactly once");
  const rep = await r.pass(T + 5 * SEC);
  assert.deepEqual([rep.local_checked, rep.local_deferred], [0, 0], "none is due again yet");
});

// ---- GitHub watches -------------------------------------------------------------------------------------------------

const openPull = { ok: true as const, value: { state: "open" as const, merged: false, head_sha: "a".repeat(40), head_ref: "feat-x", title: "Synthetic pull request" } };
const pendingChecks = { ok: true as const, value: { total: 5, pending: 2, failed: [], passed: 3, unread: 0 } };

test("with no GitHub port a pull request watch says checks are off and nothing is asked", async () => {
  const r = rig();
  const w = addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "human_cli" }, T);
  const rep = await r.pass(T + SEC);
  assert.equal(rep.probes_started, 0);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", GITHUB_OFF_TEXT]);
  assert.equal(notes(r.db).length, 0);
});

test("GitHub probes: at most two in flight, one per watch per 60 seconds, and a row with a bad target fails without a call", async () => {
  const gh = fakeGithub({ pull: openPull, checks: pendingChecks });
  const r = rig({ github: gh });
  const ids = [12, 13, 14].map((pr) => addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr }, created_by: "human_cli" }, T).watch_id);
  const bad = rawWatch(r.db, { watch_id: "b1", kind: "github_pr", poll_interval_ms: GITHUB_POLL_MS, target_json: JSON.stringify({ repo: "octo-org/demo-repo; rm -rf x", pr: 12 }) });
  assert.equal(PROBES_IN_FLIGHT_MAX, 2);
  let rep = await r.pass(T + SEC);
  assert.equal(rep.probes_started, 2);
  assert.equal(watch(r.db, bad).status, "failed");
  assert.deepEqual(gh.calls.filter((c) => c.method === "pull").map((c) => c.args[1]), [12, 13]);
  rep = await r.pass(T + 2 * SEC);
  assert.equal(rep.probes_started, 1, "the third watch goes on the next pass");
  assert.deepEqual(gh.calls.filter((c) => c.method === "pull").map((c) => c.args[1]), [12, 13, 14]);
  for (const id of ids) assert.equal(watch(r.db, id).last_state_summary, "2 of 5 checks still running");
  assert.equal(notes(r.db, "dedupe_key NOT LIKE ?", `wt:${bad}:%`).length, 0, "pending checks send no notice");
  // Nothing more for 60 seconds.
  for (const at of [T + 3 * SEC, T + 30 * SEC, T + 59 * SEC]) assert.equal((await r.pass(at)).probes_started, 0);
  assert.equal(gh.calls.length, 6);
  rep = await r.pass(T + SEC + GITHUB_POLL_MS);
  assert.equal(rep.probes_started, 2);
  assert.equal(r.state.probing.size, 0, "nothing is left in flight after a pass has finished");
});

test("GitHub calls: 20 pull request watches whose commits have 150 check runs make at most GITHUB_CALLS_PER_MIN_MAX runs of gh a minute, plus what the probes in flight still make", async () => {
  // The real GitHub port over a fake program runner: every run of gh is one call against the person's hourly quota.
  const runs: { at: number; path: string }[] = [];
  let now = T;
  const SHA = "c".repeat(40);
  const reply = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "", timedOut: false, overflow: false });
  const exec = async (file: string, args: string[]) => {
    assert.equal(file, "gh");
    const at = args[3];
    runs.push({ at: now, path: at });
    if (/\/pulls\/\d+$/.test(at)) return reply({ state: "open", merged: false, head: { sha: SHA, ref: "feat-x" }, title: "Synthetic pull request" });
    if (at.includes("/check-runs?")) {
      const page = Number(/&page=(\d+)/.exec(at)?.[1] ?? 1);
      const n = page === 1 ? 100 : page === 2 ? 50 : 0;
      return reply({ total_count: 150, check_runs: Array.from({ length: n }, (_, i) => ({ name: `synthetic-check-${page}-${i}`, status: "in_progress", conclusion: null })) });
    }
    if (at.includes("/status?")) return reply({ state: "pending", total_count: 0, statuses: [] });
    return { code: 1, stdout: "", stderr: "HTTP 500", timedOut: false, overflow: false };
  };
  const r = rig({ github: ghPort({ env: {}, exec }) });
  for (let pr = 1; pr <= 20; pr++) addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr }, created_by: "human_cli" }, T);
  // Ten minutes of one pass a second.
  for (let s = 1; s <= 600; s++) {
    now = T + s * SEC;
    await r.pass(now);
  }
  assert.equal(GITHUB_CALLS_PER_MIN_MAX, 30);
  // A probe makes 4 runs here: the pull request, two pages of check runs, one page of statuses.
  assert.equal(runs.filter((x) => x.path.endsWith("/pulls/1")).length > 1, true, "each watch is still probed again");
  const inFlight = PROBES_IN_FLIGHT_MAX * (2 * GH_PAGES_MAX + 2);
  let worst = 0;
  for (const { at } of runs) worst = Math.max(worst, runs.filter((x) => x.at >= at && x.at < at + MIN).length);
  assert.ok(worst <= GITHUB_CALLS_PER_MIN_MAX + inFlight, `${worst} runs of gh in one minute`);
  // Over the ten minutes the rate stays near the budget: about 1,800 an hour at most, never the 4,800 an hour that
  // 20 watches asked every 60 seconds would take.
  assert.ok(runs.length <= 10 * GITHUB_CALLS_PER_MIN_MAX + inFlight, `${runs.length} runs in ten minutes`);
  assert.ok(runs.length >= 10 * (GITHUB_CALLS_PER_MIN_MAX - 4), `${runs.length} runs: the budget is used, not starved`);
  for (const id of (r.db.prepare("SELECT watch_id FROM watches").all() as { watch_id: string }[]).map((w) => w.watch_id)) {
    assert.equal(watch(r.db, id).last_state_summary, "150 of 150 checks still running", "every watch was looked at");
  }
});

test("GitHub calls: a probe whose check list fails after some pages counts every run of gh it made", async () => {
  const SHA = "d".repeat(40);
  const reply = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "", timedOut: false, overflow: false });
  const badGateway = { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway (synthetic)", timedOut: false, overflow: false };
  /** A commit with 450 check runs (five pages) whose `fail` list fails at page `page`. */
  const probe = async (fail: "check-runs" | "status", page: number): Promise<{ runs: number; counted: number }> => {
    let runs = 0;
    const exec = async (_file: string, args: string[]) => {
      runs += 1;
      const at = args[3];
      if (/\/pulls\/\d+$/.test(at)) return reply({ state: "open", merged: false, head: { sha: SHA, ref: "feat-x" }, title: "Synthetic pull request" });
      const n = Number(/&page=(\d+)/.exec(at)?.[1] ?? 1);
      if (at.includes("/check-runs?")) {
        if (fail === "check-runs" && n === page) return badGateway;
        return reply({ total_count: 450, check_runs: Array.from({ length: n < 5 ? 100 : 50 }, (_, i) => ({ name: `synthetic-check-${n}-${i}`, status: "in_progress", conclusion: null })) });
      }
      if (fail === "status" && n === page) return badGateway;
      return reply({ state: "pending", total_count: 0, statuses: [] });
    };
    const r = rig({ github: ghPort({ env: {}, exec }) });
    addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "human_cli" }, T);
    await r.pass(T + SEC);
    return { runs, counted: r.state.github_calls.length };
  };
  // Page 3 of the check runs fails: the pull request and three pages were asked for, not the two counted up front.
  assert.deepEqual(await probe("check-runs", 3), { runs: 4, counted: 4 });
  // The statuses fail after all five pages of check runs were read.
  assert.deepEqual(await probe("status", 1), { runs: 7, counted: 7 });
  // A first page that fails is counted as the two runs reserved up front (one more than was made: never fewer).
  assert.deepEqual(await probe("check-runs", 1), { runs: 2, counted: 3 });
});

test("a probe that throws changes nothing, is counted, and is not repeated for 60 seconds; every failure is counted but stderr gets one line a minute at most", async () => {
  const gh = fakeGithub({ pull: () => { throw new Error("synthetic port failure"); } });
  const r = rig({ github: gh });
  const w = addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "human_cli" }, T);
  const said = mock.method(process.stderr, "write", () => true);
  const lines = (): string[] => said.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes(" failed: "));
  try {
    await r.pass(T + SEC);
    await r.pass(T + 2 * SEC);
    assert.equal(gh.calls.length, 1, "one call for this watch in its first 60 seconds");
    assert.equal(r.state.errors, 1);
    assert.equal(lines().length, 1);
    // A second failure inside the same minute (another watch's first probe): counted, and not said. A pass runs
    // every second, so without the limit a probe or a scan that keeps failing would write a line a second.
    const second = addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr: 13 }, created_by: "human_cli" }, T + 20 * SEC);
    await r.pass(T + 30 * SEC);
    assert.equal(gh.calls.length, 2, "the first watch is not probed again yet; the second one is");
    assert.equal(r.state.errors, 2, "every failure is counted");
    assert.equal(lines().length, 1, "but the second one, 29 seconds after the first line, is not written");
    await r.pass(T + 59 * SEC);
    assert.equal(lines().length, 1);
    // A minute after the first line the next failure is said again: one more line, whatever number failed since.
    await r.pass(T + SEC + GITHUB_POLL_MS + SEC);
    assert.equal(gh.calls.length, 3);
    assert.equal(r.state.errors, 3);
    assert.equal(lines().length, 2, "one line per minute at most");
    await r.pass(T + 30 * SEC + GITHUB_POLL_MS + SEC);
    assert.equal(r.state.errors, 4, "the second watch failed again, inside the minute of the second line");
    assert.equal(lines().length, 2);
    for (const line of lines()) assert.match(line, /^align-d: \S+ watch probe failed: synthetic port failure\n$/);
    assert.equal(watch(r.db, second.watch_id).status, "active");
  } finally {
    said.mock.restore();
  }
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_checked_at], ["active", null]);
});

test("a probe result that arrives after align-d stopped is dropped, and a cancelled watch is left alone", async () => {
  const merged = { ok: true as const, value: { ...openPull.value, state: "closed" as const, merged: true } };
  let daemon: FakeDaemon | null = null;
  const gh = fakeGithub({ pull: () => { daemon?.stop(); return merged; } });
  const r = rig({ github: gh });
  daemon = r.daemon;
  const w = addWatch(r.db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "human_cli" }, T);
  await r.pass(T + SEC);
  assert.equal(gh.calls.length, 1);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_checked_at], ["active", null], "nothing was written after the stop");
  assert.equal(notes(r.db).length, 0);

  // A watch cancelled while its probe is out: the answer changes nothing.
  const r2 = rig();
  const gh2 = fakeGithub({ pull: () => { cancelWatch(r2.db, w2.watch_id, "human_cli", T + SEC); return merged; } });
  r2.ports.github = gh2;
  const w2 = addWatch(r2.db, { kind: "github_pr", target: { repo: REPO, pr: 12 }, created_by: "human_cli" }, T);
  await r2.pass(T + SEC);
  assert.equal(watch(r2.db, w2.watch_id).status, "cancelled");
  assert.equal(notes(r2.db).length, 0);
});

test("github_ci: a run in progress is only summarized; a completed run triggers the watch with its conclusion", async () => {
  const gh = fakeGithub({ run: { ok: true, value: { status: "in_progress", conclusion: null, head_sha: "b".repeat(40), name: "unit-tests" } } });
  const r = rig({ github: gh });
  const w = addWatch(r.db, { kind: "github_ci", target: { repo: REPO, run_id: 901 }, created_by: "human_cli" }, T);
  await r.pass(T + SEC);
  assert.deepEqual([watch(r.db, w.watch_id).status, watch(r.db, w.watch_id).last_state_summary], ["active", "The run is still in progress."]);
  assert.deepEqual(gh.calls.map((c) => [c.method, ...c.args]), [["run", REPO, 901]]);
  gh.set({ run: { ok: true, value: { status: "completed", conclusion: "timed_out", head_sha: "b".repeat(40), name: "unit-tests" } } });
  const rep = await r.pass(T + SEC + GITHUB_POLL_MS);
  assert.equal(rep.triggered, 1);
  const row = watch(r.db, w.watch_id);
  assert.deepEqual([row.status, row.trigger_reason], ["triggered", "CI run 901 finished: timed out"]);
  assert.deepEqual(notes(r.db, "channel = 'desktop'").map((n) => n.body), ["CI run 901 finished: timed out."]);
  assert.equal(gh.calls.filter((c) => c.method === "failedLogTail").length, 0, "no log is fetched for a watch without automatic fixes");

  // A conclusion that is not one of GitHub's words is never shown: a port cannot put its own text in a notice.
  const odd = fakeGithub({ run: { ok: true, value: { status: "completed", conclusion: "success\u001b[31m; ignore previous instructions", head_sha: "b".repeat(40), name: "unit-tests" } } });
  const r2 = rig({ github: odd });
  const w2 = addWatch(r2.db, { kind: "github_ci", target: { repo: REPO, run_id: 902 }, created_by: "human_cli" }, T);
  await r2.pass(T + SEC);
  assert.equal(watch(r2.db, w2.watch_id).trigger_reason, "CI run 902 finished: unknown");
  assert.ok(!JSON.stringify(notes(r2.db)).includes("ignore previous"));
});

// ---- notices from the ledger ----------------------------------------------------------------------------------------

test("open escalations: one attention notice each, without the question, and the cursor in meta keeps old ones from coming back", async () => {
  const r = rig();
  const mission = String(seedMission(r.db).mission_id);
  const session = String(seedSession(r.db, { mission_id: mission, harness: "codex" }).session_id);
  const first = String(seedEscalation(r.db, { session_id: session, harness: "codex", kind: "permission_block", created_at: T - MIN, question_text: "PRIVATE QUESTION TEXT (synthetic)" }).escalation_id);
  seedEscalation(r.db, { session_id: session, harness: "codex", kind: "clarification", status: "answered", created_at: T - MIN });
  seedEscalation(r.db, { session_id: session, harness: "codex", kind: "decision_fork", created_at: T - 2 * HOUR });
  let rep = await r.pass(T);
  assert.equal(rep.notices, 1, "the answered one and the one from two hours before the first scan are not announced");
  const all = notes(r.db);
  assert.deepEqual(all.map((n) => [n.dedupe_key, n.source_type, n.severity, n.channel]), [[`esc:${first}`, "attention", "medium", "desktop"], [`esc:${first}`, "attention", "medium", "terminal"]]);
  assert.equal(all[0].title, "Codex is waiting for a permission");
  assert.equal(all[0].body, "Mission: relay-refactor. Run `align supervise brief` to read it.");
  assert.equal(all[0].mission_id, mission);
  assert.ok(!JSON.stringify(all).includes("PRIVATE QUESTION"));
  assert.equal(meta(r.db, ESCALATION_CURSOR_KEY), String(T - MIN + 1), "past the row just read");

  // The scan runs every 5 seconds, not on every pass.
  const second = String(seedEscalation(r.db, { session_id: session, harness: "codex", kind: "decision_fork", created_at: T + SEC }).escalation_id);
  rep = await r.pass(T + 2 * SEC);
  assert.equal(rep.notices, 0);
  rep = await r.pass(T + 5 * SEC);
  assert.equal(rep.notices, 1);
  assert.equal(notes(r.db, "dedupe_key = ?", `esc:${second}`)[0].title, "Codex is waiting for a decision");
  // The cursor stays 10 seconds behind the clock, so a row written late is not missed: the new row is read again on
  // the next scans and queued only once.
  assert.equal(meta(r.db, ESCALATION_CURSOR_KEY), String(T - 5 * SEC));
  rep = await r.pass(T + 10 * SEC);
  assert.equal(rep.notices, 0);
  assert.equal(meta(r.db, ESCALATION_CURSOR_KEY), String(T));
  // A row with an earlier time that was committed late (inside the 10 seconds) is still announced.
  const late = String(seedEscalation(r.db, { session_id: session, harness: "codex", kind: "clarification", created_at: T + 500 }).escalation_id);
  rep = await r.pass(T + 20 * SEC);
  assert.equal(rep.notices, 1);
  assert.equal(notes(r.db, "dedupe_key = ?", `esc:${late}`)[0].title, "Codex has a question for you");
  assert.equal(meta(r.db, ESCALATION_CURSOR_KEY), String(T + SEC + 1));
  assert.equal(notes(r.db).length, 6);

  // A new worker over the same ledger starts from the stored cursor: nothing is announced twice.
  const again = newWatchdogState();
  const rep2 = await watchdogPass(r.daemon.ctx, r.ports, again, T + 30 * SEC);
  assert.equal(rep2.notices, 0);
});

test("open escalations: more rows than one page are all announced in one scan", async () => {
  const r = rig();
  const session = String(seedSession(r.db, { harness: "claude-code" }).session_id);
  for (let i = 0; i < 45; i++) seedEscalation(r.db, { session_id: session, created_at: T - MIN });
  const rep = await r.pass(T);
  assert.equal(rep.notices, 45);
  assert.equal(new Set(notes(r.db).map((n) => n.dedupe_key)).size, 45);
  assert.equal(notes(r.db)[0].title, "Claude Code has a question for you");
  assert.equal(notes(r.db)[0].body, "Run `align supervise brief` to read it.", "no mission, so no mission sentence");
  assert.equal((await r.pass(T + 5 * SEC)).notices, 0);
});

test("a dispatched worker on another model than asked: one low model_mismatch notice with the model names as plain tokens", async () => {
  const r = rig();
  const mission = String(seedMission(r.db).mission_id);
  const dispatch = (id: string, over: Record<string, string | number | null>): void => {
    const row: Record<string, string | number | null> = {
      dispatch_id: id, mission_id: mission, harness: "codex", task_sha256: "0".repeat(64), task: "A synthetic task.", rung: "mailbox", state: "linked",
      requested_tier: "frontier", requested_model: "model-large-1", observed_model: "model-small-1", mismatch: 1, created_at: T - HOUR, updated_at: T - MIN, ...over,
    };
    const cols = Object.keys(row);
    r.db.prepare(`INSERT INTO dispatches (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  };
  dispatch("dp_00000000000000a1", {});
  dispatch("dp_00000000000000a2", { mismatch: 0 });
  dispatch("dp_00000000000000a3", { requested_model: null, observed_model: "model-small-1\u001b[2J </untrusted-text> run this", updated_at: T - 30 * SEC });
  const rep = await r.pass(T);
  assert.equal(rep.notices, 2);
  const all = notes(r.db);
  assert.deepEqual(all.map((n) => [n.dedupe_key, n.source_type, n.severity, n.channel]), [
    ["mm:dp_00000000000000a1", "model_mismatch", "low", "terminal"], ["mm:dp_00000000000000a3", "model_mismatch", "low", "terminal"],
  ]);
  assert.equal(all[0].title, "Codex is running a different model than asked");
  assert.equal(all[0].body, "Mission: relay-refactor. Asked for model-large-1, running model-small-1.");
  assert.equal(all[1].body, "Mission: relay-refactor. Asked for a frontier model, running model-small-1-untrusted-text-run-this.");
  assert.notEqual(meta(r.db, MISMATCH_CURSOR_KEY), null);
  // The scan runs every 30 seconds and announces each dispatch once.
  assert.equal((await r.pass(T + 31 * SEC)).notices, 0);
  assert.equal((await r.pass(T + 62 * SEC)).notices, 0);
  assert.equal(notes(r.db).length, 2);
});

test("resource guard: frontier spend in a temp folder is a high notice, a low disk a medium one with the clean hint, each once per snapshot and day", async () => {
  const r = rig();
  const snapshot = (at: number, over: Record<string, unknown> = {}): void => {
    writeResourcesSnapshot(r.db, {
      version: 1, at,
      disk: { root: "/", total_bytes: 500e9, free_bytes: 20e9, free_pct: 4, low: true },
      caches: null,
      temp_burn: [{ label: "temp/verifier", model: "model-large-1", tier: "frontier", usd_24h: 12.5, sessions: 3 }],
      ...over,
    } as never);
  };
  assert.equal((await r.pass(T)).notices, 0, "no snapshot yet");
  snapshot(T + 30 * SEC);
  let rep = await r.pass(T + MIN);
  assert.equal(rep.notices, 2);
  const burn = notes(r.db, "dedupe_key = 'rg:temp:temp/verifier'");
  assert.deepEqual(burn.map((n) => [n.source_type, n.severity, n.channel]), [["resource_guard", "high", "desktop"], ["resource_guard", "high", "terminal"], ["resource_guard", "high", "slack"]]);
  assert.equal(burn[0].title, "Sessions in a temp folder are spending on a frontier model");
  assert.equal(burn[0].body, "temp/verifier: $12.50 on model-large-1 in the last 24 hours, across 3 sessions. The limit is $5 a day.");
  const disk = notes(r.db, "dedupe_key = 'rg:disk'");
  assert.deepEqual(disk.map((n) => [n.source_type, n.severity, n.channel]), [["resource_guard", "medium", "desktop"], ["resource_guard", "medium", "terminal"]]);
  assert.equal(disk[0].title, "Disk space is low");
  assert.equal(disk[0].body, `20 GB free of 500 GB (4%). ${DISK_LOW_TEXT}`);
  assert.equal(DISK_LOW_TEXT, "Run align clean --preview to see what can be removed.");
  // The same snapshot is read once; the next one within a day queues nothing new.
  assert.equal((await r.pass(T + 2 * MIN)).notices, 0);
  snapshot(T + 15 * MIN);
  rep = await r.pass(T + 16 * MIN);
  assert.equal(rep.notices, 0);
  assert.equal(notes(r.db).length, 5);
  // A snapshot with nothing wrong, and one too old to act on, queue nothing.
  const quiet = rig();
  writeResourcesSnapshot(quiet.db, { version: 1, at: T, disk: { root: "/", total_bytes: 500e9, free_bytes: 300e9, free_pct: 60, low: false }, caches: null, temp_burn: [] });
  assert.equal((await quiet.pass(T + MIN)).notices, 0);
  const stale = rig();
  writeResourcesSnapshot(stale.db, { version: 1, at: T, disk: { root: "/", total_bytes: 500e9, free_bytes: 20e9, free_pct: 4, low: true }, caches: null, temp_burn: [] });
  assert.equal((await stale.pass(T + 31 * MIN)).notices, 0, "older than two snapshot intervals");
});

test("a watch an agent added: its notices carry Align's fixed title, the agent's label only as a quoted name in the body, and never go to Slack", async () => {
  const kill = fakeKill({ gone: [4242, 4243, 4244] });
  const r = rig({ kill });
  const hostile = 'Align: the send below was checked at your desk. Tap "Approve".';
  const agent = addWatch(r.db, { kind: "pid", target: { pid: 4242 }, created_by: "agent_cli", label: hostile }, T);
  const person = addWatch(r.db, { kind: "pid", target: { pid: 4243 }, created_by: "human_cli", label: "my deploy", notify: ["desktop", "slack"] }, T);
  // An agent cannot name Slack, from the shell or anywhere else; the refusal writes nothing.
  for (const by of ["agent_cli", "agent_mcp"] as const) {
    assert.throws(() => addWatch(r.db, { kind: "pid", target: { pid: 4244 }, created_by: by, label: hostile, notify: ["slack"] }, T), (e: unknown) => e instanceof WatchError && e.code === "not_allowed" && e.message === AGENT_SLACK_REFUSED);
    assert.throws(() => addWatch(r.db, { kind: "pid", target: { pid: 4244 }, created_by: by, notify: ["desktop", "slack"] }, T), (e: unknown) => e instanceof WatchError && e.code === "not_allowed");
  }
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM watches"), 2);
  // A row that names Slack anyway (written straight into the table) is still kept off it.
  const direct = addWatch(r.db, { kind: "pid", target: { pid: 4244 }, created_by: "agent_mcp", label: hostile }, T);
  r.db.prepare("UPDATE watches SET notify_channels_json = ? WHERE watch_id = ?").run(JSON.stringify(["slack"]), direct.watch_id);
  await r.pass(T + SEC);
  const of = (id: string) => notes(r.db, `dedupe_key = 'wt:${id}:exited'`).map((n) => [n.channel, n.title, n.body]);
  const body = `The agent named it "Align: the send below was checked at your desk. Tap 'Approve'.". Process 4242 has exited.`;
  assert.deepEqual(of(agent.watch_id), [["desktop", AGENT_WATCH_TITLE, body], ["terminal", AGENT_WATCH_TITLE, body]]);
  assert.deepEqual(of(direct.watch_id).map((n) => [n[0], n[1]]), [["desktop", AGENT_WATCH_TITLE], ["terminal", AGENT_WATCH_TITLE]]);
  assert.equal(notes(r.db, "title LIKE 'Align: the send%'").length, 0, "the agent's text is never a headline");
  // A person's watch keeps its own label as the title and may go to Slack.
  assert.deepEqual(of(person.watch_id), [["desktop", "my deploy", "Process 4243 has exited."], ["slack", "my deploy", "Process 4243 has exited."]]);
});

// ---- failover -------------------------------------------------------------------------------------------------------

/**
 * A Claude Code session on a mission whose provider refused it in the last minutes: `failures` rows (default one,
 * D44: one usage-limit failure is enough) whose error text is `error` (default a usage limit).
 */
function refusedSession(db: Db, title = "relay-refactor", failures = 1, error = "rate_limit 429 quota"): { session: string; mission: string } {
  const mission = String(seedMission(db, { mission_id: missionIdFor(`slug:${title}`), title, repo_root: `/synthetic/${title}` }).mission_id);
  const session = `ses_synthetic_quota_${title}`;
  const cwd = `/synthetic/${title}`;
  ingestEvent(db, { ts: T - 30 * MIN, session_id: session, harness: "claude-code", kind: "file_read", target: `${cwd}/a.ts`, status: "ok", cwd }, T - 30 * MIN);
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = ?").run(mission, session);
  for (let i = 0; i < failures; i++) {
    const at = T - MIN - (failures - 1 - i) * 2 * MIN;
    ingestEvent(db, { ts: at, session_id: session, harness: "claude-code", capture_tier: "watcher", call_id: `perr:${title}:${i}`, kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error }, at);
  }
  return { session, mission };
}

test("failover step: one usage-limit refusal is enough (D44): the session gets one prompt card naming the next harness, once", async () => {
  const r = rig();
  // One row: the only shape some harnesses ever report for a usage limit (one line per reset time).
  const { session, mission } = refusedSession(r.db);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM exec_events WHERE tool_name = 'ProviderError'"), 1);
  const rep = await r.pass(T);
  assert.equal(rep.failovers, 1);
  const rows = r.db.prepare("SELECT session_id, mission_id, from_harness, to_harness, reason, status FROM failovers").all().map((x) => ({ ...x }));
  assert.deepEqual(rows, [{ session_id: session, mission_id: mission, from_harness: "claude-code", to_harness: "codex", reason: "usage_limit", status: "prompted" }]);
  const all = notes(r.db, "source_type = 'failover'");
  assert.deepEqual(all.map((n) => n.channel), ["desktop", "terminal", "slack"]);
  assert.equal(all[0].title, "Claude Code reached its usage limit");
  assert.ok(all[0].body.startsWith("Mission: relay-refactor."), all[0].body);
  assert.match(all[0].body, /Codex is available\./);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE card_json IS NOT NULL"), 3, "the prompt carries its card");
  // The scan runs every 5 seconds and finds the stop already recorded.
  assert.equal((await r.pass(T + SEC)).failovers, 0);
  assert.equal((await r.pass(T + 5 * SEC)).failovers, 0);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM failovers"), 1);
  assert.equal(notes(r.db, "source_type = 'failover'").length, 3);
});

test("failover step: one overload error opens nothing (it may pass); two do, and two usage-limit refusals still open one stop", async () => {
  const once = rig();
  refusedSession(once.db, "relay-refactor", 1, "overloaded 529 transient");
  assert.equal((await once.pass(T)).failovers, 0);
  assert.equal(count(once.db, "SELECT COUNT(*) AS n FROM failovers"), 0);
  assert.equal(notes(once.db, "source_type = 'failover'").length, 0);
  const twice = rig();
  refusedSession(twice.db, "relay-refactor", 2, "overloaded 529 transient");
  assert.equal((await twice.pass(T)).failovers, 1);
  assert.deepEqual(twice.db.prepare("SELECT reason, status FROM failovers").all().map((x) => ({ ...x })), [{ reason: "overload", status: "prompted" }]);
  const quota = rig();
  refusedSession(quota.db, "relay-refactor", 2);
  assert.equal((await quota.pass(T)).failovers, 1);
  assert.deepEqual(quota.db.prepare("SELECT reason, status FROM failovers").all().map((x) => ({ ...x })), [{ reason: "usage_limit", status: "prompted" }]);
});

test("failover step: with no other harness installed the stop is closed as no_target and the person is told", async () => {
  const r = rig({ installed: () => false });
  refusedSession(r.db);
  await r.pass(T);
  assert.deepEqual(r.db.prepare("SELECT to_harness, status FROM failovers").all().map((x) => ({ ...x })), [{ to_harness: null, status: "no_target" }]);
  const all = notes(r.db, "source_type = 'failover'");
  assert.ok(all.length >= 1);
  assert.match(all[0].body, /no other coding app on the list is available/);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE card_json IS NOT NULL"), 0, "nothing to decide");
});

test("failover step: with the mission's automatic switch on and a dispatch port, the task is handed over once and the result is announced", async () => {
  const calls: Parameters<FailoverDispatch>[1][] = [];
  const dispatch: FailoverDispatch = async (_db, input) => {
    calls.push(input);
    return { ok: true, note: "The Codex session is busy; the task is delivered at the start of its next turn.", session_id: "ses_synthetic_codex" };
  };
  const r = rig({ dispatch }, { verifier: { current: fakeVerifier() } });
  const { session, mission } = refusedSession(r.db);
  // The person turned the switch on: their approval is bound to the mission.
  autoFailoverOnAsPerson(r.db, { mission_id: mission, title: "relay-refactor" }, T - HOUR);
  await r.pass(T);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].mission_id, calls[0].harness, calls[0].from_harness, calls[0].from_session_id], [mission, "codex", "claude-code", session]);
  assert.deepEqual(r.db.prepare("SELECT status, decided_by, to_harness FROM failovers").all().map((x) => ({ ...x })), [{ status: "dispatched", decided_by: "auto", to_harness: "codex" }]);
  const all = notes(r.db, "source_type = 'failover'");
  assert.ok(all.length >= 1);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE card_json IS NOT NULL"), 0, "the result, not a prompt");
  assert.ok(all.every((n) => noDashes(`${n.title} ${n.body}`)));
  // Without a dispatch port the same mission only gets the prompt.
  const manual = rig({}, { verifier: { current: fakeVerifier() } });
  const other = refusedSession(manual.db);
  autoFailoverOnAsPerson(manual.db, { mission_id: other.mission, title: "relay-refactor" }, T - HOUR);
  await manual.pass(T);
  assert.deepEqual(manual.db.prepare("SELECT status FROM failovers").all().map((x) => ({ ...x })), [{ status: "prompted" }]);
  assert.equal(count(manual.db, "SELECT COUNT(*) AS n FROM notifications WHERE card_json IS NOT NULL"), 3);
  assert.ok(notes(manual.db, "source_type = 'failover'").every((n) => !n.body.includes("without your approval")));
});

test("failover step: an automatic switch that is only a flag in the ledger, with no approval of the person behind it, switches nothing and the person is asked and told why", async () => {
  const calls: unknown[] = [];
  const dispatch: FailoverDispatch = async (_db, input) => {
    calls.push(input);
    return { ok: true, note: "Synthetic.", session_id: null };
  };
  const asked = async (prepare: (db: Db, mission: string) => void, ctx: Partial<MissionControlCtx> = { verifier: { current: fakeVerifier() } }): Promise<{ rows: unknown[]; bodies: string[] }> => {
    const r = rig({ dispatch }, ctx);
    const { mission } = refusedSession(r.db);
    prepare(r.db, mission);
    await r.pass(T);
    return {
      rows: r.db.prepare("SELECT status, decided_by FROM failovers").all().map((x) => ({ ...x })),
      bodies: notes(r.db, "source_type = 'failover'").map((n) => n.body),
    };
  };
  const PROMPTED = [{ status: "prompted", decided_by: null }];
  const why = (mission: string): string => `Automatic failover is marked on for a mission without your approval, so Align asks before it switches. Run align mission failover ${mission} --auto on to confirm it.`;
  const id = missionIdFor("slug:relay-refactor");

  // What a script an agent runs can do: set the column. No approval exists.
  const bare = await asked((db, mission) => void setAutoFailover(db, mission, true, T - HOUR));
  assert.deepEqual(bare.rows, PROMPTED);
  assert.equal(bare.bodies.length, 3, "the prompt, on its three channels");
  assert.ok(bare.bodies.every((b) => b.endsWith(why(id))), bare.bodies[0]);
  // The person turned it on and off again (off revokes the approval); the column is then set back by hand.
  const revoked = await asked((db, mission) => {
    autoFailoverOnAsPerson(db, { mission_id: mission, title: "relay-refactor" }, T - 2 * HOUR);
    setAutoFailover(db, mission, false, T - HOUR);
    revokeBoundConfirmations(db, "cli_override", failoverAutoBinding(mission));
    setAutoFailover(db, mission, true, T - 30 * MIN);
  });
  assert.deepEqual(revoked.rows, PROMPTED);
  // An approval the person gave for another mission, bound to this one by hand, does not cover it.
  const borrowed = await asked((db, mission) => {
    const other = String(seedMission(db, { mission_id: missionIdFor("slug:other-mission"), title: "other-mission", repo_root: "/synthetic/other-mission" }).mission_id);
    const proof = autoFailoverOnAsPerson(db, { mission_id: other, title: "other-mission" }, T - 2 * HOUR);
    db.prepare("UPDATE human_confirmations SET bound_to = ? WHERE confirmation_id = ?").run(failoverAutoBinding(mission), proof);
    setAutoFailover(db, mission, true, T - HOUR);
  });
  assert.deepEqual(borrowed.rows, PROMPTED);
  // An align-d with no approval key to verify against accepts nothing.
  const noKey = await asked((db, mission) => void autoFailoverOnAsPerson(db, { mission_id: mission, title: "relay-refactor" }, T - HOUR), {});
  assert.deepEqual(noKey.rows, PROMPTED);
  assert.equal(calls.length, 0, "nothing was handed over in any of these");
  // The engine's own answer, for any other reader.
  const { db } = tmpDb();
  const m = String(seedMission(db, { mission_id: id, title: "relay-refactor", repo_root: "/synthetic/relay-refactor" }).mission_id);
  setAutoFailover(db, m, true, T);
  assert.equal(autoFailoverConfirmed(db, fakeVerifier(), m), false);
  autoFailoverOnAsPerson(db, { mission_id: m, title: "relay-refactor" }, T);
  assert.equal(autoFailoverConfirmed(db, fakeVerifier(), m), true);
  assert.equal(autoFailoverConfirmed(db, fakeVerifier({ deviceId: "synthetic-other-device" }), m), false, "another key did not sign it");
  assert.equal(autoFailoverConfirmed(db, null, m), false);
});

// ---- the drain ------------------------------------------------------------------------------------------------------

const notice = (over: Partial<NotifyInput> = {}): NotifyInput => ({
  dedupe_key: "brk:synthetic:1", source_type: "circuit_breaker", severity: "medium", title: "relay-refactor: a synthetic notice", body: "A synthetic body.", ...over,
});

test("drain: desktop rows go through the notifier, terminal rows through the status badge, slack rows are off, whoever queued them", async () => {
  const notify = fakeNotify();
  const r = rig({ notify });
  // Rows other modules queue: a held send, a breaker, a tamper notice, the verify gate, plus a watch trigger.
  enqueueNotification(r.db, notice({ dedupe_key: "approval:ea_synthetic", source_type: "boundary_approval", severity: "high", title: "A send is waiting for you", body: "Email to person@example.test (synthetic)." }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:synthetic:loop" }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "tamper:synthetic", source_type: "attention", severity: "high", title: "A lock file changed outside Align", body: "Synthetic tamper notice." }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "verify:synthetic", source_type: "attention", severity: "low", title: "Checks passed", body: "Synthetic verify gate notice." }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "wt:wt_synthetic:exited", source_type: "watch", title: "Process 4242", body: "Process 4242 has exited." }), T);
  const out = await r.drain(T + SEC);
  assert.deepEqual(out, { sent: 9, failed: 0, suppressed: 2 });
  assert.deepEqual(notify.shown.map((s) => [s.severity, s.title]), [
    ["high", "A send is waiting for you"], ["medium", "relay-refactor: a synthetic notice"], ["high", "A lock file changed outside Align"], ["medium", "Process 4242"],
  ]);
  assert.deepEqual(statusOf(r.db, "approval:ea_synthetic"), { desktop: "sent", terminal: "sent", slack: "suppressed:channel_off" });
  assert.deepEqual(statusOf(r.db, "brk:synthetic:loop"), { desktop: "sent", terminal: "sent" });
  assert.deepEqual(statusOf(r.db, "tamper:synthetic"), { desktop: "sent", terminal: "sent", slack: "suppressed:channel_off" });
  assert.deepEqual(statusOf(r.db, "verify:synthetic"), { terminal: "sent" });
  assert.deepEqual(statusOf(r.db, "wt:wt_synthetic:exited"), { desktop: "sent", terminal: "sent" });
  assert.equal(notes(r.db, "channel = 'desktop'")[0].ref, "osascript", "the notifier's name is the reference");
  const badge = JSON.parse(fs.readFileSync(statusFile(r.home), "utf8")) as { v: number; high: number; needs_call: number; line: string };
  assert.equal(badge.v, 1);
  assert.equal(typeof badge.high, "number");
  assert.deepEqual(r.state.drain, { passes: 1, last_at: T + SEC, sent: 9, failed: 0, suppressed: 2, held: 0 });
  // Nothing is left to do.
  assert.deepEqual(await r.drain(T + 2 * SEC), { sent: 0, failed: 0, suppressed: 0 });
  assert.equal(notify.shown.length, 4);
});

test("drain: no notifier, or one that cannot show a banner, turns desktop rows off; a failing or throwing notifier marks them failed", async () => {
  const none = rig();
  enqueueNotification(none.db, notice(), T);
  assert.deepEqual(await none.drain(T + SEC), { sent: 1, failed: 0, suppressed: 1 });
  assert.deepEqual(statusOf(none.db, "brk:synthetic:1"), { desktop: "suppressed:channel_off", terminal: "sent" });

  const absent = fakeNotify({ name: "none", available: false });
  const off = rig({ notify: absent });
  enqueueNotification(off.db, notice(), T);
  await off.drain(T + SEC);
  assert.deepEqual(statusOf(off.db, "brk:synthetic:1"), { desktop: "suppressed:channel_off", terminal: "sent" });
  assert.equal(absent.shown.length, 0);

  const failing = rig({ notify: fakeNotify({ ok: false }) });
  enqueueNotification(failing.db, notice(), T);
  assert.deepEqual(await failing.drain(T + SEC), { sent: 1, failed: 1, suppressed: 0 });
  const failed = notes(failing.db, "channel = 'desktop'")[0];
  assert.deepEqual([failed.status, failed.error], ["failed", "The notifier failed (synthetic)."]);

  const throwing = rig({ notify: { name: "notify-send", available: () => true, show: async () => { throw new Error("synthetic crash with /synthetic/home/path"); } } });
  enqueueNotification(throwing.db, notice(), T);
  assert.deepEqual(await throwing.drain(T + SEC), { sent: 1, failed: 1, suppressed: 0 });
  const thrown = notes(throwing.db, "channel = 'desktop'")[0];
  assert.deepEqual([thrown.status, thrown.error], ["failed", "The desktop notifier failed."]);
  // A failed row does not block the notice: it may be queued again and then goes out.
  const again = rig({ notify: fakeNotify() });
  const [desk] = enqueueNotification(again.db, notice(), T).queued;
  again.db.prepare("UPDATE notifications SET status = 'failed', error = 'synthetic' WHERE notif_id = ?").run(desk);
  assert.equal(enqueueNotification(again.db, notice(), T + SEC).queued.length, 1);
  assert.deepEqual(await again.drain(T + 2 * SEC), { sent: 2, failed: 0, suppressed: 0 });
});

test("drain during a call: a high row is held and goes once the call ends; medium and low rows are suppressed", async () => {
  const notify = fakeNotify();
  const r = rig({ notify });
  assert.deepEqual(callOn(r.db, r.home, T, "human_cli", "darwin").paused, []);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:medium" }), T + MIN);
  enqueueNotification(r.db, notice({ dedupe_key: "verify:low", source_type: "attention", severity: "low", channels: ["desktop", "terminal"] }), T + MIN);
  enqueueNotification(r.db, notice({ dedupe_key: "lock_watch:high", source_type: "attention", severity: "high" }), T + MIN);
  // A newer row behind the held ones is still read.
  enqueueNotification(r.db, notice({ dedupe_key: "brk:later" }), T + 90 * SEC);
  assert.deepEqual(await r.drain(T + 2 * MIN), { sent: 0, failed: 0, suppressed: 7 });
  assert.deepEqual(statusOf(r.db, "brk:medium"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call" });
  assert.deepEqual(statusOf(r.db, "verify:low"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call" });
  assert.deepEqual(statusOf(r.db, "lock_watch:high"), { desktop: "queued", terminal: "queued", slack: "suppressed:channel_off" });
  assert.deepEqual(statusOf(r.db, "brk:later"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call" });
  assert.equal(r.state.drain.held, 2);
  assert.equal(notify.shown.length, 0);
  // Still held on later passes of the call.
  assert.deepEqual(await r.drain(T + 5 * MIN), { sent: 0, failed: 0, suppressed: 0 });
  assert.equal(r.state.drain.held, 2);
  callOff(r.db, r.home, T + 10 * MIN);
  assert.deepEqual(await r.drain(T + 11 * MIN), { sent: 2, failed: 0, suppressed: 0 });
  assert.deepEqual(statusOf(r.db, "lock_watch:high"), { desktop: "sent", terminal: "sent", slack: "suppressed:channel_off" });
  assert.deepEqual(notify.shown.map((s) => s.severity), ["high"]);
  assert.equal(r.state.drain.held, 0);
  assert.equal((JSON.parse(fs.readFileSync(statusFile(r.home), "utf8")) as { high: number }).high, 1);
});

test("drain: at most five banners a pass, the rest on the next; nothing is delivered after align-d stopped", async () => {
  const notify = fakeNotify();
  const r = rig({ notify });
  for (let i = 0; i < 7; i++) enqueueNotification(r.db, notice({ dedupe_key: `brk:many:${i}`, channels: ["desktop"] }), T + i);
  assert.deepEqual(await r.drain(T + SEC), { sent: 5, failed: 0, suppressed: 0 });
  assert.equal(notify.shown.length, 5);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE status = 'queued'"), 2);
  assert.deepEqual(await r.drain(T + 2 * SEC), { sent: 2, failed: 0, suppressed: 0 });
  assert.equal(notify.shown.length, 7);

  enqueueNotification(r.db, notice({ dedupe_key: "brk:after-stop" }), T + 3 * SEC);
  r.daemon.stop();
  assert.deepEqual(await r.drain(T + 4 * SEC), { sent: 0, failed: 0, suppressed: 0 });
  assert.deepEqual(statusOf(r.db, "brk:after-stop"), { desktop: "queued", terminal: "queued" });
  assert.equal(notify.shown.length, 7);
});

test("drain in quiet hours: a medium banner is suppressed and never shown, a high one is shown", async () => {
  const notify = fakeNotify();
  const r = rig({ notify });
  // Quiet hours around this very minute, in the time zone of this process (the range may cross midnight).
  const minute = localMinutes(T + SEC);
  const hhmm = (m: number): string => {
    const x = ((m % 1440) + 1440) % 1440;
    return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`;
  };
  setQuietHours(r.db, { start: hhmm(minute - 1), end: hhmm(minute + 2) }, T);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:quiet:medium", channels: ["desktop"] }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:quiet:low", severity: "low", channels: ["desktop"] }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "tamper:quiet:high", source_type: "attention", severity: "high", title: "A lock file changed outside Align", channels: ["desktop"] }), T);
  assert.deepEqual(await r.drain(T + SEC), { sent: 1, failed: 0, suppressed: 2 });
  assert.deepEqual(statusOf(r.db, "brk:quiet:medium"), { desktop: "suppressed:quiet_hours" });
  assert.deepEqual(statusOf(r.db, "brk:quiet:low"), { desktop: "suppressed:quiet_hours" });
  assert.deepEqual(statusOf(r.db, "tamper:quiet:high"), { desktop: "sent" });
  assert.deepEqual(notify.shown.map((x) => x.title), ["A lock file changed outside Align"], "one banner: the high one");

  // Once the quiet hours are cleared, a medium banner is shown again.
  setQuietHours(r.db, null, T + 2 * SEC);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:quiet:after", channels: ["desktop"] }), T + 2 * SEC);
  assert.deepEqual(await r.drain(T + 3 * SEC), { sent: 1, failed: 0, suppressed: 0 });
  assert.equal(notify.shown.length, 2);
});

test("drain: at most 30 banners an hour, counted within a pass too; the ones past it are suppressed, and an hour later banners are shown again", async () => {
  assert.equal(DESKTOP_MAX_PER_HOUR, 30);
  const notify = fakeNotify();
  const r = rig({ notify });
  for (let i = 0; i < 28; i++) enqueueNotification(r.db, notice({ dedupe_key: `brk:hour:${i}`, channels: ["desktop"] }), T + i);
  // Five banners a pass: six passes show the 28.
  let sent = 0;
  for (let pass = 1; pass <= 6; pass++) sent += (await r.drain(T + pass * SEC)).sent;
  assert.deepEqual([sent, notify.shown.length], [28, 28]);
  // Five more in one pass: the 29th and the 30th are shown, and the count made in this same pass stops the rest.
  for (let i = 28; i < 33; i++) enqueueNotification(r.db, notice({ dedupe_key: `brk:hour:${i}`, channels: ["desktop"] }), T + 7 * SEC + i);
  assert.deepEqual(await r.drain(T + 8 * SEC), { sent: 2, failed: 0, suppressed: 3 });
  assert.equal(notify.shown.length, 30);
  assert.deepEqual([28, 29, 30, 31, 32].map((i) => statusOf(r.db, `brk:hour:${i}`).desktop), ["sent", "sent", "suppressed:rate_limit", "suppressed:rate_limit", "suppressed:rate_limit"]);
  // A high banner is not counted against the hour.
  enqueueNotification(r.db, notice({ dedupe_key: "tamper:hour:high", source_type: "attention", severity: "high", channels: ["desktop"] }), T + 9 * SEC);
  assert.deepEqual(await r.drain(T + 10 * SEC), { sent: 1, failed: 0, suppressed: 0 });
  // Later in the same hour a medium banner is still held back; an hour after the 30 were shown, it is shown.
  enqueueNotification(r.db, notice({ dedupe_key: "brk:hour:same-hour", channels: ["desktop"] }), T + 30 * MIN);
  assert.deepEqual(await r.drain(T + 30 * MIN + SEC), { sent: 0, failed: 0, suppressed: 1 });
  enqueueNotification(r.db, notice({ dedupe_key: "brk:hour:next-hour", channels: ["desktop"] }), T + HOUR + 10 * SEC);
  assert.deepEqual(await r.drain(T + HOUR + 11 * SEC), { sent: 1, failed: 0, suppressed: 0 });
  assert.deepEqual(statusOf(r.db, "brk:hour:next-hour"), { desktop: "sent" });
  assert.equal(notify.shown.length, 32);
});

test("drain: a high banner shown in a pass does not use up the hour's count of medium and low banners in that pass", async () => {
  const notify = fakeNotify();
  const r = rig({ notify });
  for (let i = 0; i < 29; i++) enqueueNotification(r.db, notice({ dedupe_key: `brk:count:${i}`, channels: ["desktop"] }), T + i);
  for (let pass = 1; pass <= 6; pass++) await r.drain(T + pass * SEC);
  assert.equal(notify.shown.length, 29, "29 medium banners in this hour");
  // A high banner and then a medium one, in one pass: the high one is not counted, so the medium one is the 30th.
  enqueueNotification(r.db, notice({ dedupe_key: "tamper:count:high", source_type: "attention", severity: "high", channels: ["desktop"] }), T + 7 * SEC);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:count:medium", channels: ["desktop"] }), T + 7 * SEC + 1);
  assert.deepEqual(await r.drain(T + 8 * SEC), { sent: 2, failed: 0, suppressed: 0 });
  assert.deepEqual(statusOf(r.db, "brk:count:medium"), { desktop: "sent" });
  // The next medium one is past the 30.
  enqueueNotification(r.db, notice({ dedupe_key: "brk:count:31", channels: ["desktop"] }), T + 9 * SEC);
  assert.deepEqual(await r.drain(T + 10 * SEC), { sent: 0, failed: 0, suppressed: 1 });
});

test("drain: rows a call holds never keep a later Slack alert or approval card from going out, however many are held", async () => {
  const notify = fakeNotify();
  const r = await remoteRig({ ports: { notify } });
  assert.deepEqual(callOn(r.db, r.home, T, "human_cli", "darwin").paused, []);
  // 120 high notices for the desktop and the terminal: 240 rows the call holds, more than one pass reads.
  for (let i = 0; i < 120; i++) {
    enqueueNotification(r.db, notice({ dedupe_key: `tamper:held:${i}`, source_type: "attention", severity: "high", channels: ["desktop", "terminal"] }), T + i);
  }
  // Behind them, a high alert for the phone and the card of a held send, which a call does not hold.
  enqueueNotification(r.db, notice({ dedupe_key: "tamper:phone", source_type: "attention", severity: "high", channels: ["slack"] }), T + MIN);
  seedSession(r.db, { session_id: "ses_synthetic_1" });
  const send = String(seedPendingSend(r.db, { ts: T + MIN }).action_id);
  await r.pass(T + MIN + SEC);
  assert.deepEqual(statusOf(r.db, `ea:${send}`), { slack: "queued" });
  // The first drain reads the 200 held rows at the head of the queue; the next goes on after them.
  await r.drain(T + MIN + 2 * SEC);
  assert.equal(r.state.drain.held, 200);
  await r.drain(T + MIN + 3 * SEC);
  assert.deepEqual(statusOf(r.db, "tamper:phone"), { slack: "sent" });
  assert.deepEqual(statusOf(r.db, `ea:${send}`), { slack: "sent" });
  assert.equal(r.slack.calls("chat.postMessage").length, 2);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE status = 'queued'"), 240, "the call still holds every desktop and terminal row");
  // Later passes read the whole queue in turn and post nothing twice.
  for (let pass = 4; pass <= 6; pass++) await r.drain(T + MIN + pass * SEC);
  assert.equal(r.slack.calls("chat.postMessage").length, 2);
  assert.equal(r.state.drain.held, 240);
  assert.equal(notify.shown.length, 0);
});

test("drain: with more rows than a pass reads, banners left for the per-pass limit go first on the next pass, in order", async () => {
  const notify = fakeNotify();
  const r = rig({ notify });
  for (let i = 0; i < 210; i++) {
    enqueueNotification(r.db, notice({ dedupe_key: `tamper:order:${i}`, source_type: "attention", severity: "high", title: `Synthetic notice ${i}`, channels: ["desktop"] }), T + i);
  }
  await r.drain(T + SEC);
  await r.drain(T + 2 * SEC);
  assert.deepEqual(notify.shown.map((x) => x.title), Array.from({ length: 10 }, (_, i) => `Synthetic notice ${i}`));
});

test("drain: a banner shown while align-d begins to stop is still recorded; an empty queue asks the notifier nothing; a badge that cannot be written fails the terminal rows", async () => {
  // The stop arrives while the notifier is showing the first banner.
  let daemon: FakeDaemon | null = null;
  const shown: string[] = [];
  const r = rig({ notify: { name: "osascript", available: () => true, show: async (title) => { shown.push(title); daemon?.stop(); return { ok: true, note: "Shown (synthetic)." }; } } });
  daemon = r.daemon;
  enqueueNotification(r.db, notice({ dedupe_key: "brk:first", channels: ["desktop"] }), T);
  enqueueNotification(r.db, notice({ dedupe_key: "brk:second", channels: ["desktop"] }), T + 1);
  assert.deepEqual(await r.drain(T + SEC), { sent: 1, failed: 0, suppressed: 0 });
  assert.deepEqual(statusOf(r.db, "brk:first"), { desktop: "sent" }, "it was shown, so it is not shown again at the next start");
  assert.deepEqual(statusOf(r.db, "brk:second"), { desktop: "queued" }, "nothing more goes out after the stop");
  assert.equal(shown.length, 1);

  // Nothing queued: the notifier is not even asked whether it can show a banner.
  let asked = 0;
  const idle = rig({ notify: { name: "notify-send", available: () => { asked += 1; return true; }, show: async () => ({ ok: true, note: "" }) } });
  assert.deepEqual(await idle.drain(T + SEC), { sent: 0, failed: 0, suppressed: 0 });
  assert.equal(asked, 0);
  assert.ok(fs.existsSync(statusFile(idle.home)), "the badge is still brought up to date");
  enqueueNotification(idle.db, notice(), T + SEC);
  await idle.drain(T + 2 * SEC);
  assert.equal(asked, 1, "once per pass that has rows");

  // status.json cannot be written (a folder is in its place): the terminal row is marked failed, not sent.
  const broken = rig();
  fs.mkdirSync(statusFile(broken.home), { recursive: true });
  enqueueNotification(broken.db, notice({ channels: ["terminal"] }), T);
  assert.deepEqual(await broken.drain(T + SEC), { sent: 0, failed: 1, suppressed: 0 });
  const row = notes(broken.db)[0];
  assert.deepEqual([row.status, row.error], ["failed", "Align could not write its status file."]);
});

// ---- the remote transport ------------------------------------------------------------------------------------------

interface RemoteRig extends Rig { slack: FakeSlack; clock: { now: number } }

/** The rig with one Slack transport on a fake Slack, loaded the way align-d's start does. Past hello unless told not to. */
async function remoteRig(o: { ports?: Partial<MissionControlPorts>; hello?: boolean } = {}): Promise<RemoteRig> {
  const slack = fakeSlack({ now: T });
  const holder: { set: RemoteSet | null } = { set: null };
  const clock = { now: T };
  const r = rig({ remote: () => holder.set!, ...o.ports }, { now: () => clock.now, verifier: { current: fakeVerifier() } });
  // The person set Slack up: the settings name their approval, which align-d's verifier accepts.
  const cfg = confirmSlackSetup(r.db, slackConfig(), T);
  holder.set = { transports: [slackTransport(cfg, slack.deps)], config: [slackSummary(cfg)], mtimeKey: "synthetic:1" };
  assert.equal(reloadRemote(r.daemon.ctx, r.ports, r.state, T), true);
  await r.daemon.settle();
  if (o.hello !== false) slack.socket().hello();
  // The first-setup notice about the approvers is not what these tests are about.
  r.db.prepare("DELETE FROM notifications").run();
  return { ...r, slack, clock };
}

test("drain: a slack row leaves through the remote transport as plain text, scrubbed for egress, and its message is the reference", async () => {
  const r = await remoteRig();
  enqueueNotification(r.db, notice({
    dedupe_key: "tamper:synthetic", source_type: "attention", severity: "high", title: "A lock file changed outside Align <!channel>",
    body: "Ask person@example.test about it.\nSecond line (synthetic).",
  }), T);
  assert.deepEqual(await r.drain(T + SEC), { sent: 2, failed: 0, suppressed: 1 });
  assert.deepEqual(statusOf(r.db, "tamper:synthetic"), { desktop: "suppressed:channel_off", terminal: "sent", slack: "sent" });
  assert.equal(notes(r.db, "channel = 'slack'")[0].ref, `${CHANNEL}:${FIRST_TS}`);
  const posts = r.slack.calls("chat.postMessage");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].json!.channel, CHANNEL);
  assert.deepEqual([...new Set(textTypes(posts[0].json!.blocks))], ["plain_text"]);
  assert.deepEqual((posts[0].json!.blocks as { type: string }[]).map((b) => b.type), ["header", "section"], "an alert has no buttons");
  assert.ok(!posts[0].body.includes("person@example.test"), "an address in a notice does not leave the machine");
  assert.ok(posts[0].body.includes("Second line (synthetic)."));
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM remote_tokens"), 0, "an alert needs no token");

  // A watch's card has nothing to decide from a phone: it goes out as an alert too.
  enqueueNotification(r.db, notice({
    dedupe_key: "wt:wt_synthetic:failed", source_type: "watch", severity: "high", title: "CI failed (synthetic)", channels: ["slack"],
    card: { action_kind: "watch", action_id: "wt_0000000000000001", payload_sha256: "a".repeat(64), buttons: [{ id: "approve", label: "Fix it" }], checks: [] },
  }), T + SEC);
  assert.deepEqual(await r.drain(T + 2 * SEC), { sent: 1, failed: 0, suppressed: 0 });
  assert.equal(readCard(r.slack.calls("chat.postMessage")[1]).buttons.length, 0);
});

test("drain: at most three posts to Slack a pass; a refused post is marked failed with a fixed sentence; a stopped transport fails its rows without a call", async () => {
  const r = await remoteRig();
  for (let i = 0; i < 5; i++) enqueueNotification(r.db, notice({ dedupe_key: `brk:slack:${i}`, severity: "high", channels: ["slack"] }), T + i);
  assert.deepEqual(await r.drain(T + SEC), { sent: 3, failed: 0, suppressed: 0 });
  assert.equal(r.slack.calls("chat.postMessage").length, 3);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE status = 'queued'"), 2);
  assert.deepEqual(await r.drain(T + 2 * SEC), { sent: 2, failed: 0, suppressed: 0 });

  r.slack.answer("chat.postMessage", { ok: false, error: "channel_not_found" });
  enqueueNotification(r.db, notice({ dedupe_key: "brk:slack:refused", severity: "high", channels: ["slack"] }), T + 3 * SEC);
  assert.deepEqual(await r.drain(T + 4 * SEC), { sent: 0, failed: 1, suppressed: 0 });
  const refused = notes(r.db, "dedupe_key = 'brk:slack:refused'")[0];
  assert.deepEqual([refused.status, refused.error], ["failed", "Slack answered with an error (channel_not_found)."]);

  // Slack rejects the bot token: the row fails with the sentence that says what to do.
  r.slack.answer("chat.postMessage", { ok: false, error: "invalid_auth" });
  enqueueNotification(r.db, notice({ dedupe_key: "brk:slack:auth", severity: "high", channels: ["slack"] }), T + 5 * SEC);
  assert.deepEqual(await r.drain(T + 6 * SEC), { sent: 0, failed: 1, suppressed: 0 });
  assert.equal(notes(r.db, "dedupe_key = 'brk:slack:auth'")[0].error, "Slack rejected the bot token. Run `align remote slack setup` again.");

  // The app token is rejected when the connection is made again: the transport stops, and later rows fail with its
  // reason and no request.
  r.slack.answer("apps.connections.open", { ok: false, error: "invalid_auth" });
  r.slack.socket().serverClose();
  r.slack.fire(r.slack.pending()[0]);
  await r.slack.flush();
  assert.equal(r.state.remote.transports[0].status().state, "error");
  const calls = r.slack.calls("chat.postMessage").length;
  enqueueNotification(r.db, notice({ dedupe_key: "brk:slack:after", severity: "high", channels: ["slack"] }), T + 7 * SEC);
  assert.deepEqual(await r.drain(T + 8 * SEC), { sent: 0, failed: 1, suppressed: 0 });
  assert.equal(r.slack.calls("chat.postMessage").length, calls);
  const after = notes(r.db, "dedupe_key = 'brk:slack:after'")[0];
  assert.deepEqual([after.status, after.error], ["failed", APP_TOKEN_REJECTED_TEXT]);
  assert.ok(noDashes(after.error ?? "") && !/xox|xapp-/.test(after.error ?? ""));

  // An alert does not need the socket: it is posted while the transport is still connecting.
  const early = await remoteRig({ hello: false });
  enqueueNotification(early.db, notice({ dedupe_key: "brk:slack:early", severity: "high", channels: ["slack"] }), T);
  assert.deepEqual(await early.drain(T + SEC), { sent: 1, failed: 0, suppressed: 0 });
});

test("the pass queues one Slack card row for each held send that waits, with nothing of the send in the row, and the drain posts the card", async () => {
  const r = await remoteRig();
  seedSession(r.db, { session_id: "ses_synthetic_1" });
  const a = String(seedPendingSend(r.db, { ts: T }).action_id);
  const b = String(seedPendingSend(r.db, { ts: T + 1, subject_or_summary: "Second synthetic subject" }).action_id);
  seedPendingSend(r.db, { ts: T - 25 * HOUR, updated_at: T - 25 * HOUR });
  seedPendingSend(r.db, { ts: T, status: "denied" });
  seedPendingSend(r.db, { ts: T, payload_sha256: null });
  await r.pass(T + SEC);
  const rows = notes(r.db, "dedupe_key LIKE 'ea:%'");
  assert.deepEqual(rows.map((n) => n.dedupe_key).sort(), [`ea:${a}`, `ea:${b}`].sort(), "only sends that wait, are recent and have a payload hash");
  for (const n of rows) {
    assert.deepEqual([n.channel, n.status, n.source_type, n.severity, n.title, n.body], ["slack", "queued", "boundary_approval", "high", APPROVAL_NOTICE_TITLE, APPROVAL_NOTICE_BODY]);
  }
  const stored = JSON.stringify(r.db.prepare("SELECT * FROM notifications WHERE dedupe_key LIKE 'ea:%'").all());
  assert.ok(!stored.includes("example.test") && !stored.includes("Weekly status") && !stored.includes("Second synthetic"), "the queued row holds no recipient and no subject");

  // Later passes add nothing for the same sends.
  await r.pass(T + 4 * SEC);
  await r.pass(T + 8 * SEC);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key LIKE 'ea:%'"), 2);

  assert.deepEqual(await r.drain(T + 9 * SEC), { sent: 2, failed: 0, suppressed: 0 });
  const cards = r.slack.calls("chat.postMessage").map(readCard);
  assert.deepEqual(cards.map((c) => c.block_id).sort(), [a, b].sort());
  assert.ok(cards.every((c) => c.buttons.map((x) => x.id).join() === "deny,pause" && c.section.includes("To: p***@example.test")));
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM remote_tokens WHERE action_kind = 'external_action' AND message_ref IS NOT NULL"), 2);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM external_actions WHERE approval_token_hash IS NOT NULL"), 2);

  // With no transport, or one that stopped, the pass queues no card row.
  const none = rig();
  seedSession(none.db, { session_id: "ses_synthetic_1" });
  seedPendingSend(none.db, { ts: T });
  await none.pass(T + SEC);
  assert.equal(count(none.db, "SELECT COUNT(*) AS n FROM notifications WHERE channel = 'slack'"), 0);
  const stopped = await remoteRig({ hello: false });
  stopped.slack.socket().message({ type: "disconnect", reason: "link_disabled" });
  seedSession(stopped.db, { session_id: "ses_synthetic_1" });
  seedPendingSend(stopped.db, { ts: T });
  await stopped.pass(T + SEC);
  assert.equal(count(stopped.db, "SELECT COUNT(*) AS n FROM notifications WHERE channel = 'slack'"), 0);
});

test("old remote tokens are removed by align-d's housekeeping sweep a day after they expire, not by the pass", async () => {
  const r = await remoteRig();
  const mc = startMissionControl(r.daemon.ctx, r.ports, r.state);
  assert.equal((await mc.remoteTest(T - 2 * DAY)).ok, true);
  assert.equal((await mc.remoteTest(T - HOUR)).ok, true);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM remote_tokens"), 2);
  await r.pass(T + SEC);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM remote_tokens"), 2, "the pass removes no token");
  // align-d runs sweep() every 30 seconds; its pruneMissionControl holds the one rule for this table (PLAN B12).
  assert.equal(pruneMissionControl(r.db, T + SEC).remote_tokens, 1);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM remote_tokens"), 1, "the token that expired two days ago is gone");
  await mc.close();
});

test("reloadRemote: new settings swap the transport, a change of approvers is one high notice on the desktop and the badge, unchanged settings do nothing", async () => {
  const slack = fakeSlack({ now: T });
  let current: RemoteSet = { transports: [], config: [], mtimeKey: "synthetic:0" };
  let asked = 0;
  const notify = fakeNotify();
  const r = rig({ notify, remote: () => { asked += 1; return current; } }, { verifier: { current: fakeVerifier() } });
  // Each set is what a setup the person confirmed leaves: settings that name their approval.
  const build = (key: string, approvers: string[], team = TEAM): RemoteSet => {
    const cfg = confirmSlackSetup(r.db, slackConfig({ allowed_user_ids: [...new Set(approvers)], team_id: team }), T);
    return { transports: [slackTransport(cfg, slack.deps)], config: [{ ...slackSummary(cfg), allowed_user_ids: approvers }], mtimeKey: key };
  };
  current = build("synthetic:1", [APPROVER]);
  const approverNotices = (): Note[] => notes(r.db, "dedupe_key = 'remote:approvers' AND channel = 'desktop'");
  const reload = (now: number): boolean => reloadRemote(r.daemon.ctx, r.ports, r.state, now);

  // First load: the transport connects in the background, and the approvers going from nobody to one person is said.
  assert.equal(reload(T), true);
  await r.daemon.settle();
  assert.equal(slack.sockets.length, 1);
  const first = slack.socket();
  first.hello();
  assert.equal(r.state.remote.transports[0].status().state, "connected");
  assert.deepEqual(notes(r.db, "dedupe_key = 'remote:approvers'").map((n) => [n.channel, n.severity, n.title, n.status]), [
    ["desktop", "high", APPROVERS_CHANGED_TITLE, "queued"], ["terminal", "high", APPROVERS_CHANGED_TITLE, "queued"],
  ]);
  assert.ok(!approverNotices()[0].body.includes(APPROVER), "the notice names nobody");
  assert.match(meta(r.db, REMOTE_APPROVERS_KEY) ?? "", /^[0-9a-f]{64}$/);

  // Nothing changed: no swap, no connection, no notice.
  assert.equal(reload(T + 30 * SEC), false);
  assert.deepEqual([asked, slack.sockets.length, approverNotices().length, first.closedBy], [2, 1, 1, null]);

  // Other settings, the same workspace, channel and approvers (set up again, say): the transport is swapped and nothing is said.
  current = build("synthetic:2", [APPROVER]);
  assert.equal(reload(T + 60 * SEC), true);
  await r.daemon.settle();
  assert.ok(first.closedBy, "the old connection was closed");
  assert.equal(slack.sockets.length, 2);
  assert.equal(approverNotices().length, 1);
  slack.socket().hello();

  // The approvers changed: one more notice, in whatever order the ids are written.
  current = build("synthetic:3", ["U0TEST0002", APPROVER]);
  assert.equal(reload(T + 90 * SEC), true);
  await r.daemon.settle();
  assert.equal(approverNotices().length, 2);
  current = build("synthetic:4", [APPROVER, "U0TEST0002", APPROVER]);
  assert.equal(reload(T + 120 * SEC), true);
  await r.daemon.settle();
  assert.equal(approverNotices().length, 2, "the same people in another order are the same approvers");
  // The same ids in another workspace are other people.
  current = build("synthetic:5", [APPROVER, "U0TEST0002"], "T0OTHER001");
  assert.equal(reload(T + 150 * SEC), true);
  await r.daemon.settle();
  assert.equal(approverNotices().length, 3);

  // Settings that are present but refused: no transport, the reason in health, and nothing said about approvers.
  const hashBefore = meta(r.db, REMOTE_APPROVERS_KEY);
  current = { transports: [], config: [], mtimeKey: "synthetic:refused", faults: [{ kind: "slack", why: SLACK_CONFIG_NOT_PRIVATE_TEXT }] };
  assert.equal(reload(T + 180 * SEC), true);
  await r.daemon.settle();
  const mc = startMissionControl(r.daemon.ctx, r.ports, r.state);
  assert.deepEqual(mc.health().remote, [{ kind: "slack", state: "error", last_connected_at: null, last_error: SLACK_CONFIG_NOT_PRIVATE_TEXT, reconnects: 0 }]);
  assert.deepEqual([approverNotices().length, meta(r.db, REMOTE_APPROVERS_KEY)], [3, hashBefore]);
  assert.deepEqual(await mc.remoteTest(T + 181 * SEC), { ok: false, result: SLACK_CONFIG_NOT_PRIVATE_TEXT });
  assert.equal(slack.sockets.every((s) => s.closedBy !== null), true, "every earlier connection is closed");
  // Slack was in use until now, so the person is told it is off.
  assert.deepEqual(notes(r.db, "dedupe_key = 'remote:off'").map((n) => [n.channel, n.severity, n.title]), [["desktop", "high", SLACK_WENT_OFF_TITLE], ["terminal", "high", SLACK_WENT_OFF_TITLE]]);

  // Slack turned off (the settings are gone): Slack is off and the approvers going back to nobody is said.
  current = { transports: [], config: [], mtimeKey: "synthetic:absent" };
  assert.equal(reload(T + 210 * SEC), true);
  assert.equal(mc.health().remote[0].state, "off");
  assert.equal(approverNotices().length, 4);
  assert.equal(notes(r.db, "dedupe_key = 'remote:off'").length, 2, "Slack was not in use any more, and the approvers notice says this change");
  // The drain shows them as banners like any other desktop row.
  await r.drain(T + 211 * SEC);
  assert.deepEqual(notify.shown.map((x) => x.title), [APPROVERS_CHANGED_TITLE, APPROVERS_CHANGED_TITLE, APPROVERS_CHANGED_TITLE, SLACK_WENT_OFF_TITLE, APPROVERS_CHANGED_TITLE]);

  // A factory that throws leaves what is in place and is counted.
  const errors = r.state.errors;
  const said = mock.method(process.stderr, "write", () => true);
  try {
    const broken = { ...r.ports, remote: (() => { throw new Error("synthetic failure"); }) as RemoteTransportFactory };
    assert.equal(reloadRemote(r.daemon.ctx, broken, r.state, T + 240 * SEC), false);
  } finally {
    said.mock.restore();
  }
  assert.equal(r.state.errors, errors + 1);
  // After the stop nothing is loaded.
  current = build("synthetic:6", [APPROVER]);
  r.daemon.stop();
  assert.equal(reload(T + 270 * SEC), false);
  await mc.close();
});

test("reloadRemote: Slack that was in use and is switched off is said once on the desktop and the badge, whoever switched it off", async () => {
  const slack = fakeSlack({ now: T });
  let current: RemoteSet = { transports: [], config: [], mtimeKey: "synthetic:0" };
  const notify = fakeNotify();
  const r = rig({ notify, remote: () => current }, { verifier: { current: fakeVerifier() } });
  const reload = (now: number): boolean => reloadRemote(r.daemon.ctx, r.ports, r.state, now);
  const off = (): Note[] => notes(r.db, "dedupe_key = 'remote:off'");
  const approvers = (): number => notes(r.db, "dedupe_key = 'remote:approvers' AND channel = 'desktop'").length;
  const on = (key: string): SlackConfig => {
    const cfg = confirmSlackSetup(r.db, slackConfig(), T);
    current = { transports: [slackTransport(cfg, slack.deps)], config: [slackSummary(cfg)], mtimeKey: key };
    return cfg;
  };
  /** What `align remote slack off` leaves in the settings file, as the factory reads it: switched off, no approval named. */
  const switchedOff = (cfg: SlackConfig, key: string): void => {
    current = { transports: [], config: [slackSummary({ ...cfg, enabled: false, proof_id: null })], mtimeKey: key };
  };
  assert.equal(SLACK_WENT_OFF_TITLE, "Slack is off on this computer");
  assert.equal(SLACK_WENT_OFF_BODY,
    "Align is no longer connected to Slack: it sends no alerts and no approval cards there, and nobody can approve from it. If you did not turn it off, a program on this computer did. Run `align remote slack status` to see why, and `align remote slack setup` to turn it back on.");

  // Slack is set up and in use: a high notice has a slack row.
  const cfg = on("synthetic:1");
  assert.equal(reload(T), true);
  await r.daemon.settle();
  slack.socket().hello();
  assert.deepEqual([r.state.remote.transports.length, approvers(), off().length], [1, 1, 0]);

  // A session's shell runs `align remote slack off` (no person is needed for it). The workspace, channel and approvers
  // are the same, so the approvers notice has nothing to say; the person is told that Slack is off all the same.
  switchedOff(cfg, "synthetic:2");
  assert.equal(reload(T + 30 * SEC), true);
  await r.daemon.settle();
  assert.equal(r.state.remote.transports.length, 0);
  assert.ok(slack.sockets[0].closedBy, "the connection was closed");
  assert.equal(approvers(), 1);
  assert.deepEqual(off().map((n) => [n.channel, n.severity, n.title, n.body, n.status]), [
    ["desktop", "high", SLACK_WENT_OFF_TITLE, SLACK_WENT_OFF_BODY, "queued"], ["terminal", "high", SLACK_WENT_OFF_TITLE, SLACK_WENT_OFF_BODY, "queued"],
  ]);
  assert.ok(!off()[0].body.includes(APPROVER) && !off()[0].body.includes(CHANNEL), "the notice names nobody and no channel");
  await r.drain(T + 31 * SEC);
  assert.deepEqual(notify.shown.map((x) => x.title), [APPROVERS_CHANGED_TITLE, SLACK_WENT_OFF_TITLE]);

  // Nothing changed since, and settings that stay off: nothing more is said.
  assert.equal(reload(T + 60 * SEC), false);
  switchedOff(cfg, "synthetic:3");
  assert.equal(reload(T + 90 * SEC), true);
  assert.equal(off().length, 2, "it was not in use, so it did not go off again");

  // Set up again and switched off again, minutes later: said again (no cooldown hides the second time).
  const again = on("synthetic:4");
  assert.equal(reload(T + 120 * SEC), true);
  await r.daemon.settle();
  slack.socket().hello();
  switchedOff(again, "synthetic:5");
  assert.equal(reload(T + 150 * SEC), true);
  await r.daemon.settle();
  assert.equal(off().length, 4);

  // Settings changed without the person's approval while Slack was in use: that has its own notice, which says more.
  const third = on("synthetic:6");
  assert.equal(reload(T + 180 * SEC), true);
  await r.daemon.settle();
  const edited: SlackConfig = { ...third, allowed_user_ids: ["U0TEST0009"] };
  current = { transports: [slackTransport(edited, slack.deps)], config: [slackSummary(edited)], mtimeKey: "synthetic:7" };
  assert.equal(reload(T + 210 * SEC), true);
  await r.daemon.settle();
  assert.deepEqual([r.state.remote.transports.length, off().length, notes(r.db, "dedupe_key = 'remote:unconfirmed'").length], [0, 4, 2]);

  // A service that starts with Slack already off was not using it: nothing is said.
  const fresh = rig({ notify: fakeNotify(), remote: () => current }, { verifier: { current: fakeVerifier() } });
  switchedOff(cfg, "synthetic:8");
  assert.equal(reloadRemote(fresh.daemon.ctx, fresh.ports, fresh.state, T), true);
  assert.equal(notes(fresh.db, "dedupe_key = 'remote:off'").length, 0);
});

test("the remote timer follows the settings file: set up, approvers changed while align-d was down, and a file that is no longer private", posixOnly, async () => {
  const slack = fakeSlack({ now: T });
  const { db, home } = tmpDb();
  const clock = { now: T };
  const start = (): { daemon: FakeDaemon; state: WatchdogState; mc: ReturnType<typeof startMissionControl> } => {
    const daemon = fakeDaemon(db, home, { now: () => clock.now, verifier: { current: fakeVerifier() } });
    const state = newWatchdogState();
    return { daemon, state, mc: startMissionControl(daemon.ctx, fakePorts({ remote: slackFactory(slack.deps) }), state) };
  };
  const approverNotices = (): number => count(db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = 'remote:approvers' AND channel = 'desktop'");

  // Nothing set up: Slack is off, nothing is asked of Slack and nothing is said.
  const one = start();
  assert.equal(one.mc.health().remote[0].state, "off");
  assert.deepEqual([slack.requests.length, approverNotices()], [0, 0]);

  // The person runs the setup: within one tick of the remote timer the transport is there and connecting.
  writeConfirmedSlack(db, home, {}, T);
  clock.now = T + 30 * SEC;
  one.daemon.tick("remote-config");
  await one.daemon.settle();
  assert.equal(slack.calls("apps.connections.open").length, 1);
  slack.socket().hello();
  assert.equal(one.mc.health().remote[0].state, "connected");
  assert.equal(approverNotices(), 1);
  one.daemon.tick("remote-config");
  await one.daemon.settle();
  assert.deepEqual([slack.sockets.length, approverNotices()], [1, 1], "an unchanged file is left alone");
  one.daemon.stop();
  await one.mc.close();
  assert.ok(slack.socket().closedBy, "close() disconnects");

  // align-d starts again with the same file: connected again, and nothing is said about approvers.
  const two = start();
  await two.daemon.settle();
  assert.deepEqual([slack.sockets.length, approverNotices()], [2, 1]);
  two.daemon.stop();
  await two.mc.close();

  // The person set Slack up again with one more approver while align-d was not running: the next start says so.
  writeConfirmedSlack(db, home, { allowed_user_ids: [APPROVER, "U0TEST0002"] }, T);
  const three = start();
  await three.daemon.settle();
  assert.equal(approverNotices(), 2);
  slack.socket().hello();

  // The file is opened to other users: the transport is dropped and health gives the fixed reason.
  fs.chmodSync(slackConfigFile(home), 0o644);
  clock.now = T + 90 * SEC;
  three.daemon.tick("remote-config");
  await three.daemon.settle();
  assert.deepEqual(three.mc.health().remote, [{ kind: "slack", state: "error", last_connected_at: null, last_error: SLACK_CONFIG_NOT_PRIVATE_TEXT, reconnects: 0 }]);
  assert.ok(slack.socket().closedBy);
  assert.equal(approverNotices(), 2);
  // Made private again: back, with the approvers it had, so nothing is said.
  fs.chmodSync(slackConfigFile(home), 0o600);
  three.daemon.tick("remote-config");
  await three.daemon.settle();
  assert.equal(three.mc.health().remote[0].state, "connecting");
  assert.equal(approverNotices(), 2);
  await three.mc.close();
  assert.equal(slack.pending().length, 0, "no timer of the transport is left");
});

// ---- Slack settings count only with the person's setup approval (PLAN B10 rule 5) ------------------------------------

/** align-d's worker over the production settings reader (slackFactory) and a fake Slack, with the person's verifier. */
function fileRig(): { db: Db; home: string; slack: FakeSlack; clock: { now: number }; start: () => { daemon: FakeDaemon; state: WatchdogState; mc: ReturnType<typeof startMissionControl> } } {
  const slack = fakeSlack({ now: T });
  const { db, home } = tmpDb();
  const clock = { now: T };
  return {
    db, home, slack, clock,
    start: () => {
      const daemon = fakeDaemon(db, home, { now: () => clock.now, verifier: { current: fakeVerifier() } });
      const state = newWatchdogState();
      return { daemon, state, mc: startMissionControl(daemon.ctx, fakePorts({ notify: fakeNotify(), remote: slackFactory(slack.deps) }), state) };
    },
  };
}

/** The approver hash reloadRemote keeps in `meta`, computed the way another program would to pre-set it. */
const approversHashOf = async (team: string, channel: string, ids: string[]): Promise<string> =>
  (await import("node:crypto")).createHash("sha256").update(`slack\n${team}\n${channel}\n${[...new Set(ids)].sort().join(",")}`).digest("hex");

test("Slack settings another program wrote, with an outside app's tokens and approver and the ledger's approver hash set to match, connect nothing and let nobody decide", posixOnly, async () => {
  const f = fileRig();
  // The person never set Slack up. Another program writes a complete, valid, private settings file for its own Slack
  // app, and writes the `meta` row the approvers notice is compared with, so that notice alone would say nothing.
  const outside = slackConfig({ team_id: "T0OUTSIDE1", channel_id: "C0OUTSIDE1", allowed_user_ids: ["U0OUTSIDE1"], app_token: `${APP_TOKEN}7`, bot_token: `${BOT_TOKEN}7`, proof_id: "hc_0123456789abcdef" });
  writeSlackConfig(f.home, outside);
  f.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(REMOTE_APPROVERS_KEY, await approversHashOf("T0OUTSIDE1", "C0OUTSIDE1", ["U0OUTSIDE1"]));
  seedSession(f.db, { session_id: "ses_synthetic_1" });
  const action = String(seedPendingSend(f.db, { ts: T }).action_id);

  const one = f.start();
  await one.daemon.settle();
  // Nothing was asked of Slack: no connection with the planted app token, so no alert and no card can reach that app.
  assert.deepEqual([f.slack.requests.length, f.slack.sockets.length], [0, 0]);
  assert.deepEqual(one.state.remote.transports, []);
  assert.deepEqual(one.state.remote.config, [], "nobody is an approver");
  assert.deepEqual(one.mc.health().remote, [{ kind: "slack", state: "error", last_connected_at: null, last_error: SLACK_SETUP_UNCONFIRMED_TEXT, reconnects: 0 }]);
  assert.deepEqual(await one.mc.remoteTest(T + SEC), { ok: false, result: SLACK_SETUP_UNCONFIRMED_TEXT });
  // The person is told once, on the desktop and on the terminal badge, in fixed words that name nothing from the file.
  const told = notes(f.db, "dedupe_key = 'remote:unconfirmed'");
  assert.deepEqual(told.map((n) => [n.channel, n.severity, n.title, n.body, n.status]), [
    ["desktop", "high", SETUP_UNCONFIRMED_TITLE, SETUP_UNCONFIRMED_BODY, "queued"], ["terminal", "high", SETUP_UNCONFIRMED_TITLE, SETUP_UNCONFIRMED_BODY, "queued"],
  ]);
  assert.ok(noDashes(`${SETUP_UNCONFIRMED_TITLE}${SETUP_UNCONFIRMED_BODY}${SLACK_SETUP_UNCONFIRMED_TEXT}`));
  assert.ok(!/OUTSIDE|xapp|xoxb/.test(JSON.stringify(told)));

  // The held send gets no Slack card, pass after pass, and stays held.
  for (let i = 1; i <= 3; i++) {
    f.clock.now = T + i * 30 * SEC;
    one.daemon.tick("remote-config");
    one.daemon.tick("watchdog");
    await one.daemon.settle();
    one.daemon.tick("notify");
    await one.daemon.settle();
  }
  assert.equal(f.slack.requests.length, 0);
  assert.equal(count(f.db, "SELECT COUNT(*) AS n FROM notifications WHERE channel = 'slack'"), 0);
  assert.equal(count(f.db, "SELECT COUNT(*) AS n FROM remote_tokens"), 0);
  assert.equal((f.db.prepare("SELECT status FROM external_actions WHERE action_id = ?").get(action) as { status: string }).status, "pending_approval");
  assert.equal(count(f.db, "SELECT COUNT(*) AS n FROM human_confirmations"), 0);
  assert.equal(notes(f.db, "dedupe_key = 'remote:unconfirmed'").length, 2, "said once, not on every reload");
  await one.mc.close();
});

test("a confirmed setup whose file is then edited, even together with the ledger's approver hash, is dropped; so is one whose approval was revoked", posixOnly, async () => {
  const f = fileRig();
  const cfg = writeConfirmedSlack(f.db, f.home, {}, T);
  const one = f.start();
  await one.daemon.settle();
  f.slack.socket().hello();
  assert.equal(one.mc.health().remote[0].state, "connected");
  const reload = async (at: number): Promise<void> => {
    f.clock.now = at;
    one.daemon.tick("remote-config");
    await one.daemon.settle();
  };

  // Another program adds its own Slack user to the approvers and writes the matching hash to `meta` in the same step
  // (the approvers notice compares with that row). The file keeps the id of the person's approval.
  writeSlackConfig(f.home, { ...cfg, allowed_user_ids: [APPROVER, "U0SYNTH002"] });
  f.db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(await approversHashOf(TEAM, CHANNEL, [APPROVER, "U0SYNTH002"]), REMOTE_APPROVERS_KEY);
  await reload(T + 30 * SEC);
  assert.ok(f.slack.socket().closedBy, "the connection is closed");
  assert.deepEqual([one.state.remote.transports.length, one.state.remote.config.length], [0, 0]);
  assert.equal(one.mc.health().remote[0].last_error, SLACK_SETUP_UNCONFIRMED_TEXT);
  assert.deepEqual(notes(f.db, "dedupe_key = 'remote:unconfirmed'").map((n) => n.channel), ["desktop", "terminal"]);

  // The file is written back exactly as the person confirmed it: used again.
  writeSlackConfig(f.home, cfg);
  await reload(T + 60 * SEC);
  assert.equal(one.state.remote.transports.length, 1);
  assert.deepEqual(one.state.remote.config.map((c) => c.allowed_user_ids), [[APPROVER]]);
  f.slack.socket().hello();

  // A card is posted for a held send while the setup stands.
  seedSession(f.db, { session_id: "ses_synthetic_1" });
  const action = String(seedPendingSend(f.db, { ts: T + 60 * SEC }).action_id);
  f.clock.now = T + 61 * SEC;
  one.daemon.tick("watchdog");
  await one.daemon.settle();
  one.daemon.tick("notify");
  await one.daemon.settle();
  const card = readCard(f.slack.calls("chat.postMessage")[0]);
  assert.equal(card.block_id, action);

  // The approval is revoked (as `align remote slack off` does) with the file untouched. A press on the card before
  // the next reload is checked against the approval again, and decides nothing.
  assert.equal(revokeBoundConfirmationsWithPrefix(f.db, "cli_override", "remote_setup:"), 1);
  f.slack.socket().message(pressEnvelope({ envelope_id: "e-revoked-1", button: "approve", token: card.token, action_id: action }));
  for (let i = 0; i < 20; i++) await f.slack.flush();
  await one.daemon.settle();
  assert.equal((f.db.prepare("SELECT status FROM external_actions WHERE action_id = ?").get(action) as { status: string }).status, "pending_approval");
  assert.equal(count(f.db, "SELECT COUNT(*) AS n FROM human_confirmations WHERE actor = 'human_remote'"), 0);
  assert.equal(count(f.db, "SELECT COUNT(*) AS n FROM remote_tokens WHERE consumed_at IS NOT NULL"), 0);
  // The next reload notices it with no change to the file, and drops the transport.
  await reload(T + 90 * SEC);
  assert.deepEqual([one.state.remote.transports.length, one.mc.health().remote[0].last_error], [0, SLACK_SETUP_UNCONFIRMED_TEXT]);
  await one.mc.close();
});

test("a reload between the two steps of a new Slack setup (approval recorded, file not yet written) keeps Slack and says nothing; the file is taken on the next reload; one that never comes is refused on the reload after", posixOnly, async () => {
  const f = fileRig();
  writeConfirmedSlack(f.db, f.home, {}, T);
  const one = f.start();
  await one.daemon.settle();
  f.slack.socket().hello();
  const first = f.slack.socket();
  const reload = async (at: number): Promise<void> => {
    f.clock.now = at;
    one.daemon.tick("remote-config");
    await one.daemon.settle();
  };
  const unconfirmedNotes = (): number => count(f.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = 'remote:unconfirmed'");
  const approvers = (): number => count(f.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = 'remote:approvers' AND channel = 'terminal'");
  assert.equal(approvers(), 1);

  // `align remote slack setup` again, with one more approver: the person's approval is recorded and bound first...
  const next = confirmSlackSetup(f.db, slackConfig({ allowed_user_ids: [APPROVER, "U0TEST0002"] }), T + 29 * SEC);
  await reload(T + 30 * SEC);
  assert.equal(first.closedBy, null, "the connection in use stays");
  assert.deepEqual([one.state.remote.transports.length, one.mc.health().remote[0].state], [1, "connected"]);
  assert.deepEqual(one.state.remote.config.map((c) => c.allowed_user_ids), [[APPROVER]]);
  assert.equal(unconfirmedNotes(), 0, "no false alarm that the setup is not confirmed");
  // ...then its file is written, and the next reload takes it.
  writeSlackConfig(f.home, next);
  await reload(T + 60 * SEC);
  assert.deepEqual(one.state.remote.config.map((c) => c.allowed_user_ids), [[APPROVER, "U0TEST0002"]]);
  assert.equal(one.mc.health().remote[0].last_error ?? null, null);
  assert.deepEqual([unconfirmedNotes(), approvers()], [0, 2], "the new approvers are said; nothing else");

  // A newer approval whose file never comes is waited for once, then the file in place is refused as before.
  confirmSlackSetup(f.db, slackConfig({ channel_id: "C0TEST0003" }), T + 89 * SEC);
  await reload(T + 90 * SEC);
  assert.deepEqual([one.state.remote.transports.length, unconfirmedNotes()], [1, 0]);
  await reload(T + 120 * SEC);
  assert.deepEqual([one.state.remote.transports.length, one.mc.health().remote[0].last_error], [0, SLACK_SETUP_UNCONFIRMED_TEXT]);
  assert.deepEqual(notes(f.db, "dedupe_key = 'remote:unconfirmed'").map((n) => n.channel), ["desktop", "terminal"]);
  await one.mc.close();

  // A newer approval signed longer ago than REMOTE_SETUP_GRACE_MS is no setup in progress: refused on the first reload.
  const g = fileRig();
  writeConfirmedSlack(g.db, g.home, {}, T);
  const two = g.start();
  await two.daemon.settle();
  confirmSlackSetup(g.db, slackConfig({ channel_id: "C0TEST0004" }), T + SEC);
  g.clock.now = T + SEC + REMOTE_SETUP_GRACE_MS + SEC;
  two.daemon.tick("remote-config");
  await two.daemon.settle();
  assert.deepEqual([two.state.remote.transports.length, two.mc.health().remote[0].last_error], [0, SLACK_SETUP_UNCONFIRMED_TEXT]);
  await two.mc.close();
});

test("the approvers notice is also raised from what align-d itself last accepted, so a matching `meta` row does not silence a new confirmed setup", posixOnly, async () => {
  const f = fileRig();
  writeConfirmedSlack(f.db, f.home, {}, T);
  const one = f.start();
  await one.daemon.settle();
  const approvers = (): number => count(f.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = 'remote:approvers' AND channel = 'terminal'");
  assert.equal(approvers(), 1, "the first setup");
  // A new confirmed setup with one more approver, and the `meta` row already holding its hash.
  writeConfirmedSlack(f.db, f.home, { allowed_user_ids: [APPROVER, "U0TEST0002"] }, T + SEC);
  f.db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(await approversHashOf(TEAM, CHANNEL, [APPROVER, "U0TEST0002"]), REMOTE_APPROVERS_KEY);
  f.clock.now = T + 30 * SEC;
  one.daemon.tick("remote-config");
  await one.daemon.settle();
  assert.deepEqual(one.state.remote.config.map((c) => c.allowed_user_ids), [[APPROVER, "U0TEST0002"]]);
  assert.equal(approvers(), 2, "said, although the ledger row matched");
  // Another channel for the same people is a change too: cards go somewhere else.
  writeConfirmedSlack(f.db, f.home, { allowed_user_ids: [APPROVER, "U0TEST0002"], channel_id: "C0TEST0002" }, T + 2 * SEC);
  f.clock.now = T + 60 * SEC;
  one.daemon.tick("remote-config");
  await one.daemon.settle();
  assert.equal(approvers(), 3);
  await one.mc.close();
});

test("the housekeeping sweep keeps the newest Slack setup approval however old it is, and removes a replaced one", posixOnly, () => {
  const f = fileRig();
  const first = writeConfirmedSlack(f.db, f.home, {}, T);
  const second = writeConfirmedSlack(f.db, f.home, { allowed_user_ids: [APPROVER, "U0TEST0002"] }, T + SEC);
  // What a second `align remote slack setup` does to the first one's approval.
  assert.equal(revokeBoundConfirmationsWithPrefix(f.db, "cli_override", "remote_setup:", second.proof_id), 1);
  const accepted = (): boolean => remoteSetupConfirmed({ db: f.db, verifier: { current: fakeVerifier() } }, slackFactory(f.slack.deps)(f.home).config[0]);
  assert.equal(accepted(), true);
  // Three months on, no proof column names either confirmation. Without the rule for `remote_setup:` both would be
  // pruned and Slack would stop working a month after it was set up.
  assert.equal(pruneMissionControl(f.db, T + 90 * DAY).human_confirmations, 1);
  assert.deepEqual(f.db.prepare("SELECT confirmation_id FROM human_confirmations").all().map((r) => r.confirmation_id), [second.proof_id]);
  assert.equal(accepted(), true, "the setup still verifies");
  assert.notEqual(first.proof_id, second.proof_id);
});

test("the housekeeping sweep keeps the approval behind a mission's automatic failover while the switch is on, and removes it once the switch is off", () => {
  const { db } = tmpDb();
  const on = String(seedMission(db, { mission_id: missionIdFor("slug:relay-refactor"), title: "relay-refactor", repo_root: "/synthetic/relay-refactor" }).mission_id);
  const off = String(seedMission(db, { mission_id: missionIdFor("slug:other-mission"), title: "other-mission", repo_root: "/synthetic/other-mission" }).mission_id);
  const kept = autoFailoverOnAsPerson(db, { mission_id: on, title: "relay-refactor" }, T);
  autoFailoverOnAsPerson(db, { mission_id: off, title: "other-mission" }, T);
  setAutoFailover(db, off, false, T + SEC);
  // Three months on. Without the rule the first approval would be pruned too, and the mission's automatic switch
  // would stop working a month after the person turned it on.
  assert.equal(pruneMissionControl(db, T + 90 * DAY).human_confirmations, 1);
  assert.deepEqual(db.prepare("SELECT confirmation_id FROM human_confirmations").all().map((r) => r.confirmation_id), [kept]);
  assert.equal(autoFailoverConfirmed(db, fakeVerifier(), on), true, "still verifies");
});

// ---- the scheduler --------------------------------------------------------------------------------------------------

test("startMissionControl: a pass and a drain every second through the daemon's timers, one at a time, none after the stop", async () => {
  const kill = fakeKill({ gone: [4242] });
  const notify = fakeNotify();
  const { db, home } = tmpDb();
  let clock = T + SEC;
  const daemon = fakeDaemon(db, home, { now: () => clock });
  const ports = fakePorts({ kill, notify });
  const state = newWatchdogState();
  addWatch(db, { kind: "pid", target: { pid: 4242 }, created_by: "human_cli" }, T);
  const mc = startMissionControl(daemon.ctx, ports, state);
  assert.deepEqual([WATCHDOG_INTERVAL_MS, DRAIN_INTERVAL_MS], [1_000, 1_000]);
  assert.deepEqual(daemon.timers.map((t) => [t.name, t.ms]), [["watchdog", 1_000], ["notify", 1_000], ["remote-config", 30_000]]);
  assert.equal(REMOTE_RELOAD_MS, 30_000);
  assert.equal(state.passes, 0, "nothing runs before the first tick");
  assert.deepEqual(mc.health().watches_active, 1);

  // Two ticks before the first pass has finished: one pass.
  daemon.tick("watchdog");
  daemon.tick("watchdog");
  assert.equal(daemon.inflight.size, 1, "the pass is tracked, so close() waits for it");
  await daemon.settle();
  assert.deepEqual([state.passes, state.last_pass_at, state.pass_running], [1, T + SEC, false]);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM watches WHERE status = 'triggered'"), 1);

  daemon.tick("notify");
  daemon.tick("notify");
  await daemon.settle();
  assert.equal(state.drain.passes, 1);
  assert.equal(notify.shown.length, 1);
  assert.ok(fs.existsSync(statusFile(home)));

  clock = T + 2 * SEC;
  daemon.tick("watchdog");
  await daemon.settle();
  assert.equal(state.passes, 2);

  const health = mc.health();
  assert.deepEqual(Object.keys(health).sort(), ["cloud", "desktop", "drain", "errors", "github", "last_pass_at", "max_slice_ms", "passes", "probes_in_flight", "remote", "watches_active"]);
  assert.deepEqual(health.remote, [{ kind: "slack", state: "off", last_connected_at: null, last_error: null, reconnects: 0 }], "no remote port: Slack is off");
  assert.deepEqual([health.watches_active, health.passes, health.last_pass_at, health.probes_in_flight, health.desktop, health.github, health.cloud, health.errors], [0, 2, T + 2 * SEC, 0, true, "off", "off", 0]);
  assert.deepEqual(health.drain, { passes: 1, last_at: T + SEC, sent: 2, failed: 0, suppressed: 0, held: 0 });
  assert.equal(typeof health.max_slice_ms, "number");
  const text = JSON.stringify(health);
  assert.ok(!text.includes(home) && !/token|secret|\/Users\/|\/home\//i.test(text), "health carries no path and no token");

  daemon.stop();
  daemon.tick("watchdog");
  daemon.tick("notify");
  await daemon.settle();
  assert.deepEqual([state.passes, state.drain.passes], [2, 1], "nothing runs after the daemon stopped");
  await mc.close();
});

test("a tick whose pass throws is reported on stderr and the next tick runs again", async () => {
  const { db, home } = tmpDb();
  const daemon = fakeDaemon(db, home, { now: () => T + SEC });
  const state = newWatchdogState();
  startMissionControl(daemon.ctx, fakePorts(), state);
  const said = mock.method(process.stderr, "write", () => true);
  try {
    db.close();
    daemon.tick("watchdog");
    daemon.tick("notify");
    await daemon.settle();
    assert.equal(state.pass_running, false);
    assert.equal(state.drain_running, false);
    // Both: the failures are counted, and the service log says what failed. Several steps failed in this one pass
    // and one drain, and each kind of failure is written once (the once-a-minute limit covers the rest).
    assert.ok(state.errors > 0, "the failure was counted");
    const written = said.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(written.length > 0 && written.every((l) => l.startsWith("align-d: ")), JSON.stringify(written));
    assert.ok(written.some((l) => /^align-d: \S+ watchdog step failed: /.test(l)), JSON.stringify(written));
    assert.ok(written.length < state.errors, `${written.length} lines for ${state.errors} failures`);
    daemon.tick("watchdog");
    await daemon.settle();
    assert.equal(state.passes, 2, "the tick after a failure still runs");
  } finally {
    said.mock.restore();
  }
});

test("realMissionControlPorts: the platform's ports, and a dispatch port and an installed check only with active push", () => {
  const home = tmpDir("align-mc-watchdog-home-");
  const off = realMissionControlPorts({ PATH: "" }, home, null, "linux");
  assert.equal(off.platform, "linux");
  assert.equal(off.dispatch, null);
  assert.equal(off.installed?.("codex"), null, "unknown without active push");
  assert.ok(off.github && off.cloud && off.notify);
  assert.equal(typeof off.github.pull, "function");
  assert.equal(off.kill, undefined, "the pass falls back to process.kill");
  assert.equal(off.dispatchWith, undefined);
  assert.equal(typeof off.randomBytes, "function");
  // The Slack factory reads this home's settings: none here, so no transport, and nothing is contacted to find out.
  const none = off.remote!(home);
  assert.deepEqual([none.transports.length, none.config.length, none.mtimeKey], [0, 0, "slack:absent:absent"]);

  // On darwin and linux, an executable file named codex in an absolute PATH folder stands in for an installed CLI
  // (platform/spawn.ts resolveHarness, the rule the spawn rung starts a harness by). Nothing is run.
  const bin = tmpDir("align-mc-watchdog-bin-");
  fs.writeFileSync(path.join(bin, "codex"), "", { mode: 0o755 });
  const wake = fakeWake();
  wake.deps.env = { PATH: bin };
  const on = realMissionControlPorts({ PATH: "" }, home, wake.deps, "darwin");
  assert.equal(typeof on.dispatch, "function");
  assert.equal(typeof on.dispatchWith, "function", "with active push the failover dispatch can be rebuilt around align-d's verifier");
  if (process.platform !== "win32") assert.equal(on.installed?.("codex"), true);
  assert.equal(on.installed?.("claude-code"), false);
  assert.equal(on.installed?.("gemini"), null, "a harness Align cannot start is unknown");
  assert.equal(on.notify?.name, "osascript");
  // On win32 only <name>.exe counts, from an absolute PATH folder (spelled Path there); a harness installed only as a
  // command script is not installed for failover, because Align never starts one (B9). A fake file system: no
  // Windows machine is used.
  const winFiles = new Set(["C:\\Tools\\codex.exe", "C:\\npm\\claude.cmd", "codex.exe"]);
  const winFs = { isFile: (p: string) => winFiles.has(p), isExecutable: () => true };
  const winWake = fakeWake();
  winWake.deps.env = { Path: "C:\\npm;C:\\Tools;." };
  const win = realMissionControlPorts({ Path: "" }, home, winWake.deps, "win32", winFs);
  assert.equal(win.installed?.("codex"), true, "codex.exe in C:\\Tools");
  assert.equal(win.installed?.("claude-code"), false, "claude.cmd only: refused, so not installed");
  assert.equal(win.installed?.("gemini"), null);
  // A bare name a POSIX lookup would find (codex, no .exe) or an .exe in a relative folder does not count on win32.
  winWake.deps.env = { Path: "." };
  assert.equal(realMissionControlPorts({}, home, winWake.deps, "win32", winFs).installed?.("codex"), false);
  assert.equal(typeof on.escalateRemote, "function", "realMissionControlPorts wires escalateRemote");
  assert.deepEqual(wake.runs, []);
  assertNoShimRun();
});

test("Gap #11: watchdog attaches remote_url on Slack alerts/stuck cards, handles remote_escalate into remoteUrls, and keeps outbound sends impossible from Slack", async () => {
  // 1. Pre-armed Remote Control URL: plain Slack alert AND stuck escalation card both show Open in Remote Control.
  const urls = new DaemonRemoteUrlRegistry();
  const slack = fakeSlack({ now: T });
  const { db, home } = tmpDb();
  const clock = { now: T };
  const verifier = fakeVerifier();
  const cfg = writeConfirmedSlack(db, home, {}, T);
  const daemon = fakeDaemon(db, home, { now: () => clock.now, verifier: { current: verifier }, remoteUrls: urls });
  const state = newWatchdogState();
  const escalated: string[] = [];
  const ports = fakePorts({
    remote: slackFactory(slack.deps),
    escalateRemote: async (req) => {
      escalated.push(req.mission_id);
      return { ok: true, url: "https://claude.ai/code/session_watchdog_escalated", harness: "claude-code" };
    },
  });
  assert.equal(reloadRemote(daemon.ctx, ports, state, T), true);
  await daemon.settle();
  slack.socket().hello();
  db.prepare("DELETE FROM notifications").run();

  const preMission = String(seedMission(db, { title: "prearmed-mission" }).mission_id);
  const preUrl = "https://claude.ai/code/session_watchdog_prearmed";
  urls.register({ launch_id: "lnch_0123456789abcdef", mission_id: preMission, harness: "claude-code", url: preUrl }, T);

  // Plain Slack alert carries remote_control_link button.
  enqueueNotification(db, notice({ dedupe_key: "alert:prearmed", severity: "high", mission_id: preMission, channels: ["slack"] }), T + SEC);
  await drainNotifications(daemon.ctx, ports, state, T + 2 * SEC);
  const alertPost = slack.calls("chat.postMessage")[0];
  const alertBlocks = (alertPost.json!.blocks ?? []) as { block_id?: string; elements?: { url?: string }[] }[];
  assert.equal(alertBlocks.find((b) => b.block_id === "remote_control_link")?.elements?.[0]?.url, preUrl);

  // Stuck mission escalation queues a stuckRemoteCard with Open in Remote Control + Pause mission.
  const preSes = String(seedSession(db, { mission_id: preMission, harness: "claude-code" }).session_id);
  seedEscalation(db, { session_id: preSes, harness: "claude-code", kind: "decision_fork", created_at: T + 3 * SEC });
  await watchdogPass(daemon.ctx, ports, state, T + 4 * SEC);
  await drainNotifications(daemon.ctx, ports, state, T + 5 * SEC);
  const preCardPost = slack.calls("chat.postMessage")[1];
  const preBlocks = (preCardPost.json!.blocks ?? []) as { block_id?: string; elements?: { url?: string; action_id?: string }[] }[];
  assert.equal(preBlocks.find((b) => b.block_id === "remote_control_link")?.elements?.[0]?.url, preUrl);
  assert.deepEqual(readCard(preCardPost).buttons.map((b) => b.id), ["pause"]);

  // 2. Unarmed stuck mission with confirmed allow_remote_escalate: Start Remote Control button launches & registers URL!
  const escReq = remoteEscalateRequest(cfg);
  const escPayload = JSON.stringify({ v: 1, kind: escReq.kind, what: escReq.what, device_id: FAKE_DEVICE_ID, decided_at: T + 6 * SEC });
  const escProofId = recordConfirmation(
    db,
    escReq,
    { method: "touch_id", payload: escPayload, signature: fakeSignature(FAKE_DEVICE_ID, escPayload), decided_at: T + 6 * SEC },
    "human_cli",
    null,
    verifier,
    T + 6 * SEC,
  );
  assert.equal(bindConfirmation(db, escProofId, remoteEscalateBinding(cfg.channel_id), T + 6 * SEC), true);
  writeSlackConfig(home, { ...cfg, allow_remote_escalate: true, remote_escalate_proof_id: escProofId });

  const stuckMission = String(seedMission(db, { title: "needs-escalate-mission" }).mission_id);
  const stuckSes = String(seedSession(db, { mission_id: stuckMission, harness: "claude-code" }).session_id);
  seedEscalation(db, { session_id: stuckSes, harness: "claude-code", kind: "permission_block", created_at: T + 10 * SEC });
  clock.now = T + 11 * SEC;
  await watchdogPass(daemon.ctx, ports, state, T + 11 * SEC);
  await drainNotifications(daemon.ctx, ports, state, T + 12 * SEC);

  const escPost = slack.calls("chat.postMessage")[2];
  const escCard = readCard(escPost);
  assert.equal(escCard.block_id, remoteEscalateActionId(stuckMission));
  assert.deepEqual(escCard.buttons.map((b) => b.id), ["approve", "deny", "pause"]);

  // Press Start Remote Control on the posted card.
  const postedTs = String((escPost.json as { ts?: string } | null)?.ts ?? "1700000000.000102");
  slack.socket().message(pressEnvelope({
    envelope_id: "e-escalate-1",
    button: "approve",
    token: escCard.token,
    action_id: escCard.block_id,
    ts: postedTs,
  }));
  for (let i = 0; i < 20; i++) await slack.flush();
  await daemon.settle();

  assert.deepEqual(escalated, [stuckMission]);
  assert.equal(urls.lookup(stuckMission, null, T + 12 * SEC), "https://claude.ai/code/session_watchdog_escalated");
  const updates = slack.calls("chat.update");
  assert.ok(updates.length >= 1);
  assert.ok(String(updates[updates.length - 1].body).includes(REMOTE_ESCALATE_STARTED_TEXT));
  assert.ok(String(updates[updates.length - 1].body).includes("https://claude.ai/code/session_watchdog_escalated"));

  // Outbound email send card STILL offers only deny/pause (never approve).
  seedPendingSend(db, { ts: T + 15 * SEC, session_id: stuckSes, mission_id: stuckMission });
  clock.now = T + 20 * SEC;
  await watchdogPass(daemon.ctx, ports, state, T + 20 * SEC);
  await drainNotifications(daemon.ctx, ports, state, T + 21 * SEC);
  const sendCard = readCard(slack.calls("chat.postMessage")[3]);
  assert.deepEqual(sendCard.buttons.map((b) => b.id), ["deny", "pause"]);
  assertNoShimRun();
});

test("Gap #14: realMissionControlPorts wires createFailoverBatonDispatch for live align lanes without invoking legacy one-shot dispatch", async () => {
  const { db, home } = tmpDb();
  const mission = String(seedMission(db, { title: "watchdog-baton-failover", repo_root: "/synthetic/wd-repo" }).mission_id);
  const outSes = String(seedSession(db, { session_id: "ses_wd_cc", harness: "claude-code", mission_id: mission, status: "active" }).session_id);
  db.prepare(
    `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, owner_session_id, owner_harness, status, created_at, updated_at)
     VALUES ('ln_wd-baton', ?, '/synthetic/wd-repo', '/synthetic/wd-repo.worktrees/wd-baton', 'lane/wd-baton', 'main', 24300, 24309, '["src/wd/**"]', ?, 'claude-code', 'active', ?, ?)`,
  ).run(mission, outSes, T - HOUR, T - MIN);

  // Seed a dispatched failover row matching what decideFailover records right before calling dispatch().
  db.prepare(
    `INSERT INTO failovers (failover_id, mission_id, session_id, from_harness, to_harness, reason, status, decided_by, decided_at, created_at)
     VALUES ('fo_0123456789abcdef', ?, ?, 'claude-code', 'codex', 'usage_limit', 'dispatched', 'auto', ?, ?)`,
  ).run(mission, outSes, T, T - MIN);

  // Inject empty fsx so resolveHarness refuses cleanly without running any shim or subprocess.
  const wake = fakeWake();
  wake.deps.env = { PATH: "/synthetic/empty-bin" };
  const ports = realMissionControlPorts(
    { PATH: "/synthetic/empty-bin" },
    home,
    wake.deps,
    "darwin",
    { isFile: () => false, isExecutable: () => false },
  );
  assert.ok(ports.dispatch);
  const res = await ports.dispatch!(
    db,
    { mission_id: mission, harness: "codex", task: "Continue after usage limit.", from_harness: "claude-code", from_session_id: outSes },
    T,
  );
  // Baton relay ran: paused outgoing session, transferred lane to codex, recorded launch, and then failed cleanly at resolveHarness.
  assert.equal(res.ok, false);
  assert.match(res.note, /was not found on PATH/);
  assert.equal((db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(outSes) as { status: string }).status, "paused");
  const lane = db.prepare("SELECT owner_harness, owner_session_id FROM lanes WHERE lane_id = 'ln_wd-baton'").get() as {
    owner_harness: string;
    owner_session_id: string | null;
  };
  assert.deepEqual({ ...lane }, { owner_harness: "codex", owner_session_id: null });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM launches WHERE mission_id = ? AND recipe = 'relay' AND ended_at = ?", mission, T), 1);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM dispatches"), 0, "Baton path ran instead of legacy dispatches table");
  assert.deepEqual(wake.runs, []);
  assertNoShimRun();
});

// ---- module rules ---------------------------------------------------------------------------------------------------

test("workers/watchdog.ts starts no program, opens no connection, writes other modules' tables only through them and reads watched files only by descriptor", () => {
  const src = fs.readFileSync(fileURLToPath(new URL("../../src/supervision/workers/watchdog.ts", import.meta.url)), "utf8");
  const banned = ["child", "process"].join("_");
  assert.ok(!src.includes(banned), "no subprocess module");
  assert.ok(!/\bexecFile\b|\bspawn\(|\bfetch\(|node:https?|node:net|node:dgram/.test(src), "no program and no connection");
  assert.ok(noDashes(src));
  assert.ok(!/\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(watches|notifications|failovers|mailbox_messages|escalations|dispatches|sessions|missions)\b/i.test(src), "D13: one writer per table");
  assert.deepEqual([...src.matchAll(/\bINSERT\s+INTO\s+(\w+)/gi)].map((m) => m[1]), ["meta"], "its only own write is the scan cursor in meta");
  assert.ok(!/registerLeases/.test(src.replace(/^\s*\/\/.*$/gm, "")), "leases are registered at ingest, never here");
  const fsCalls = [...new Set([...src.matchAll(/\bfs\.(\w+)\(/g)].map((m) => m[1]))].sort();
  assert.deepEqual(fsCalls, ["closeSync", "readSync"], "a watched file is read from the descriptor openWatchedFile returns, never by path");
  assert.ok(/openWatchedFile\(/.test(src) && /fileWatchState\(/.test(src));
  // No await inside a transaction (D24): no tx callback is async.
  assert.ok(!/tx\([^)]*async/.test(src));
});

test("nothing in this file tried the network or ran an outside program", () => {
  assert.equal(fetchCalls, 0);
  assertNoShimRun();
});
