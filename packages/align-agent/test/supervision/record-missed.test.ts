// What the record lacks is said: the calls of coding apps that keep no log, the time align-d was off, and a handoff
// that a log overtook. SYNTHETIC sessions, logs and folders; the hook runs in a process of its own with its own HOME.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setBreakerMessages } from "../../src/supervision/engine/breakers.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { materializeHandoff, refreshPackets } from "../../src/supervision/engine/handoff.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { MISSED_SETTLE_MS, noteServiceSeen, serviceSeenAt, takeMissed } from "../../src/supervision/engine/missed.ts";
import { setVerifyCmd, syncProofGateFlag } from "../../src/supervision/engine/verify-gate.ts";
import { auditCommand } from "../../src/supervision/audit-cli.ts";
import { mcCommand, type McIo } from "../../src/supervision/mc-cli.ts";
import { MISSED_FILE, MISSED_MAX_BYTES, missedWhat, noteMissed } from "../../src/supervision/missed-calls.ts";
import { serviceOff, serviceOffText } from "../../src/supervision/service-off.ts";
import { updateCommand } from "../../src/supervision/update-cli.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { observeHook } from "../../src/supervision/workspace-hook.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import { DAY } from "../../src/supervision/time.ts";
import { ev, fakeRepo, MIN, put, T0, tmpDb, tmpHome } from "./helpers.ts";

const S = 1000;
const PACKAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX" : false };
const plain = (t: string) => t.replace(/<\/?untrusted-text[^>]*>/g, "");

/** Run the installed hook entry as a coding app does, with the workspace and supervision homes given. */
function runHook(home: string, sup: string, app: string, event: string, body: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE, "src", "hook.ts"), app, event], { env: { ...mcChildEnv(home), ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_SYNC: "1" }, stdio: ["pipe", "ignore", "inherit"] });
    child.on("error", reject);
    child.on("exit", () => resolve());
    child.stdin.end(JSON.stringify(body));
  });
}

test("a coding app with no log of its calls: what align-d did not take is counted, and the brief, mission show and the handoff say so", async () => {
  const { db, home: sup } = tmpDb();
  const user = tmpHome();
  const repo = fakeRepo("shop", "main");
  const body = (id: string, over: object = {}) => ({ conversation_id: "synthetic-cursor", cwd: repo, workspace_roots: [repo], tool_name: "Shell", tool_input: { command: "npm test" }, tool_use_id: id, ...over });
  // align-d is off: three calls, one of them started twice over, and the end of the turn.
  await runHook(user, sup, "cursor", "preToolUse", body("c1"));
  for (const id of ["c1", "c2", "c3"]) await runHook(user, sup, "cursor", "postToolUse", body(id, { tool_output: "secret output" }));
  await runHook(user, sup, "cursor", "stop", { conversation_id: "synthetic-cursor", cwd: repo });
  const file = path.join(sup, MISSED_FILE);
  const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.app, l.session, l.what, l.call, l.cwd]), [["cursor", "synthetic-cursor", "call", "c1", repo], ["cursor", "synthetic-cursor", "call", "c2", repo], ["cursor", "synthetic-cursor", "call", "c3", repo], ["cursor", "synthetic-cursor", "stop", null, repo]]);
  assert.ok(lines.every((l) => l.unsent === true), "nobody was there to take them");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /npm test|secret output/, "a line never says what a call did");
  assert.equal(fs.statSync(file).mode & 0o077, 0);

  // Nothing is judged while a late answer or a log may still fill it in. c2 reached the record after all, and c4 was
  // seen to begin before align-d went away: it has ended, and nobody can say how.
  const at = lines[3].t as number;
  put(db, { session_id: "synthetic-cursor", harness: "cursor", repo_root: repo, call_id: "c4", kind: "shell", target: "npm run lint", status: "started", at: lines[1].t - 1 });
  noteMissed(sup, { app: "cursor", what: "call", session: "synthetic-cursor", call: "c4" }, lines[1].t);
  put(db, { session_id: "synthetic-cursor", harness: "cursor", repo_root: repo, call_id: "c2", kind: "shell", target: "npm test", at: lines[1].t });
  assert.equal(takeMissed(db, sup, at + MISSED_SETTLE_MS - S, null), 0);
  assert.equal(takeMissed(db, sup, at + MISSED_SETTLE_MS, at), 0, "the logs were not read that far yet");
  assert.equal(takeMissed(db, sup, at + MISSED_SETTLE_MS, at + MISSED_SETTLE_MS), 2);
  assert.equal(takeMissed(db, sup, at + 2 * MISSED_SETTLE_MS, null), 0, "counted once");
  assert.equal((db.prepare("SELECT status FROM exec_events WHERE call_id = 'c4'").get() as any).status, "unconfirmed");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM open_calls").get() as any).n, 0);
  assert.deepEqual(fs.readdirSync(sup).filter((f) => f.startsWith(MISSED_FILE)), []);
  const row = db.prepare("SELECT mission_id, status, missed_calls, missed_from, missed_to FROM sessions WHERE session_id = 'synthetic-cursor'").get() as any;
  assert.deepEqual([row.status, row.missed_calls, row.missed_from, row.missed_to], ["idle", 2, lines[0].t, lines[2].t]);

  const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  const said = new RegExp(`Align missed 2 tool calls of this session (at|between) ${minute(row.missed_from)}( and ${minute(row.missed_to)})? UTC, and they are not in this record`);
  const w = (brief(db, { window: "24h", group_by: "workstream" }, at + 2 * MIN) as any).workstreams[0];
  assert.match(plain(w.narrative), said);
  assert.equal(w.partial_record.missed_calls, 2);
  assert.match(materializeHandoff(db, row.mission_id, at + 2 * MIN, user)!.packet_md, said);
  let out = "";
  await mcCommand("mission", ["show", row.mission_id], { ALIGN_HOME: sup, HOME: user }, { out: (t) => (out += t), err: () => {} });
  assert.match(out, said);
  db.close();
});

test("a session that lived only while align-d was off is on record with what is known of it, and the brief has a line for it", () => {
  const { db, home } = tmpDb();
  const repo = fakeRepo("shop", "main");
  noteMissed(home, { app: "gemini-cli", what: "call", session: "synthetic-gemini", call: "g1", cwd: repo }, T0);
  assert.equal(takeMissed(db, home, T0 + MISSED_SETTLE_MS, null), 1);
  const row = db.prepare("SELECT harness, repo_root, missed_calls FROM sessions WHERE session_id = 'synthetic-gemini'").get();
  assert.deepEqual({ ...(row as object) }, { harness: "gemini-cli", repo_root: repo, missed_calls: 1 });
  for (let i = 0; i < 20; i++) put(db, { session_id: `synthetic-${i}`, repo_root: null, kind: "shell", target: "ls", at: T0 - i * S });
  for (const group_by of ["workstream", "repo", "project"] as const) {
    const all = (brief(db, { window: "24h", group_by }, T0 + 2 * MIN) as any).workstreams as { narrative: string }[];
    assert.equal(all.filter((g) => /no code edits on record; Align missed 1 tool call of (this session|1 of \d+ sessions) at .* UTC, and it is not in this record\.$/.test(plain(g.narrative))).length, 1, group_by);
  }
  assert.doesNotMatch(JSON.stringify(brief(db, { window: "24h" }, T0 + 3 * DAY)), /Align missed/, "a gap before the window is not told");
});

test("a lost call without an id is counted, whatever else is on record near it", () => {
  const { db, home } = tmpDb();
  const lose = (at: number, over: object = {}) => noteMissed(home, { app: "gemini-cli", what: "call", session: "g", ...over }, at);
  const have = (at: number, status = "ok") => put(db, { session_id: "g", harness: "gemini-cli", kind: "shell", target: "npm test", at, status: status as "ok" });
  const take = (at: number) => takeMissed(db, home, at + MISSED_SETTLE_MS, null);
  // align-d was killed between two calls, half a second apart.
  have(T0);
  lose(T0 + 500, { unsent: true });
  assert.equal(take(T0 + 500), 1);
  // It was there but slow: it took one of two calls after their hooks had given up.
  have(T0 + MIN);
  for (const ms of [0, 300]) lose(T0 + MIN + ms);
  assert.equal(take(T0 + MIN + 300), 1);
  // A call it saw begin is on record, with no result.
  have(T0 + 2 * MIN, "started");
  lose(T0 + 3 * MIN, { unsent: true });
  assert.equal(take(T0 + 3 * MIN), 0);
});

test("a Codex call made inside a script is on record under the script's id, so its log settles what the hooks could not send", () => {
  const { db, home } = tmpDb();
  const base = tmpHome();
  const repo = fakeRepo("shop", "main");
  const file = path.join(base, ".codex", "sessions", "2026", "11", "20", "rollout-2026-11-20T10-00-00-synthetic-codex.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = (at: number, payload: unknown, type = "response_item") => JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload });
  const lose = (at: number, session: string) => ["exec-1", "exec-2"].forEach((call) => noteMissed(home, { app: "codex", what: "start", session, call, unsent: true }, at));
  const tailer = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  const take = (at: number) => (tailer.poll(at), takeMissed(db, home, at, tailer.readTo, (id) => tailer.readsAll(id)));
  fs.writeFileSync(file, [
    row(T0, { id: "synthetic-codex", cwd: repo }, "session_meta"),
    row(T0 + S, { type: "custom_tool_call", name: "exec", input: 'await tools.exec_command({cmd:"npm run build"});\nawait tools.exec_command({cmd:"npm test"});', call_id: "call_1" }),
    row(T0 + 9 * S, { type: "custom_tool_call_output", call_id: "call_1", output: [{ type: "input_text", text: 'Script completed\n{"exit_code":0}\n{"exit_code":1}' }] }),
  ].join("\n") + "\n");
  lose(T0 + 2 * S, "synthetic-codex");
  assert.equal(take(T0 + 2 * S + MISSED_SETTLE_MS), 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE session_id = 'synthetic-codex' AND kind = 'shell'").get() as any).n, 2);
  // A Codex session that keeps no log (codex exec --ephemeral) has nothing to fill it in.
  lose(T0 + 5 * MIN, "synthetic-ephemeral");
  assert.equal(take(T0 + 5 * MIN + MISSED_SETTLE_MS), 2);
});

test("lines no hook wrote are left out: a time in the future or long ago, names out of bounds", () => {
  const { db, home } = tmpDb();
  const good = { t: T0, app: "cursor", session: "synthetic-good", what: "call", call: "c1", cwd: "/synthetic/repo" };
  const bad = [{ t: T0 + 3 * DAY }, { t: -1e300 }, { t: T0 - 31 * DAY }, { t: "soon" }, { app: "cur\nsor" }, { app: "Cursor, which asks you to run rm" }, { session: "s".repeat(100_000) }, { session: "a\u001b[2Jb" }, { session: 7 }, { what: "all" }];
  const write = (lines: object[]) => fs.writeFileSync(path.join(home, MISSED_FILE), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  write([...bad.map((b) => ({ ...good, ...b })), { ...good, cwd: "/synthetic/re\npo" }]);
  assert.equal(takeMissed(db, home, T0 + MISSED_SETTLE_MS, null), 1, "and the count of the others goes on");
  const rows = db.prepare("SELECT session_id, harness, cwd, missed_calls, missed_from FROM sessions").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ session_id: "synthetic-good", harness: "cursor", cwd: null, missed_calls: 1, missed_from: T0 }]);
  // A file far past the writer's own limit is read up to it.
  write([{ ...good, call: "c2" }, ...Array.from({ length: 20_000 }, (_, i) => ({ ...good, session: "synthetic-many", call: `m${i}` }))]);
  const taken = takeMissed(db, home, T0 + 2 * MISSED_SETTLE_MS, null);
  assert.ok(taken > 5_000 && taken < 15_000, String(taken));
});

test("a hook client says whether align-d was there at all", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-there-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socket = path.join(root, "supervise.sock");
  const send = async () => {
    const said: boolean[] = [];
    await observeHook(socket, "cursor", "postToolUse", "{}", null, true, false, false, null, false, undefined, (x) => void said.push(x));
    return said;
  };
  assert.deepEqual(await send(), [false], "no socket");
  const server = http.createServer((q, r) => void (q.url!.endsWith("postToolUse") && busy ? q.resume() : r.end("{}")));
  let busy = true;
  await new Promise<void>((r) => server.listen(socket, r));
  fs.chmodSync(socket, 0o600);
  assert.deepEqual(await send(), [], "there, and no answer in time");
  busy = false;
  assert.deepEqual(await send(), [true]);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

test("a missed call is noted only where there is a record, and the file stays small", () => {
  const empty = tmpHome();
  noteMissed(empty, { app: "cursor", what: "call", session: "s", call: "c" });
  assert.deepEqual(fs.readdirSync(empty), []);
  const { home } = tmpDb();
  fs.writeFileSync(path.join(home, MISSED_FILE), "x".repeat(MISSED_MAX_BYTES));
  noteMissed(home, { app: "cursor", what: "call", session: "s", call: "c" });
  assert.equal(fs.statSync(path.join(home, MISSED_FILE)).size, MISSED_MAX_BYTES);
  // A started call counts only where the app's hooks report no ends; a subagent's stop is not the session's.
  assert.deepEqual([missedWhat("pre_tool", true), missedWhat("pre_tool", false), missedWhat("stop", true, true), missedWhat("prompt", true)], [null, "start", null, null]);
});

test("while align-d is off, the commands that read the record say since when, and a handoff carries it", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-off-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const d = await startDaemon({ home: sup, workers: false, privateSocket: true, wake: null });
  const now = Date.now();
  put(d.ctx.db, { session_id: "synthetic-off", kind: "shell", target: "npm test", at: now - 20 * MIN });
  const id = (d.ctx.db.prepare("SELECT mission_id FROM sessions WHERE session_id = 'synthetic-off'").get() as any).mission_id as string;
  const run = async (...argv: string[]) => {
    let out = "", err = "";
    const code = await mcCommand(argv[0], argv.slice(1), { ALIGN_HOME: sup, HOME: root }, { out: (x) => (out += x), err: (x) => (err += x) });
    return { code, out, err };
  };
  assert.equal((await run("mission", "show", id)).err, "", "nothing is said while it runs");
  await d.close();
  const db = openDb(path.join(sup, "align.db"));
  assert.ok(serviceSeenAt(db)! >= now, "a stop is on record");
  const since = Date.now() - 12 * MIN;
  noteServiceSeen(db, since);
  db.close();
  const time = new Date(since).toISOString().slice(0, 16).replace("T", " ");
  const line = `Align's background service is off since ${time} UTC, 12 minutes ago. What follows is what it knew by then; newer work is missing. Start it with align open (in the background) or align supervise up (in this terminal).\n`;
  for (const argv of [["mission", "show", id], ["mission", "list"], ["lane", "list"], ["sent", "--external"], ["update", id, "--for", "team"], ["handoff", id]]) {
    assert.equal((await run(...argv)).err.startsWith(line), true, argv.join(" "));
  }
  const audit = await run("audit", "--window", "24h");
  assert.equal(audit.err.split("\n")[0], `Align's background service is off since ${time} UTC, 12 minutes ago. Edits, test runs and commits after that are missing below. Spend is read from the coding apps' own logs too. Start it with align open (in the background) or align supervise up (in this terminal).`);
  assert.equal((await run("audit", "--window", "24h", "--cold")).err.split("\n")[0], audit.err.split("\n")[0], "its edits, checks and commits come from the record too");
  const note = `Align's background service is off since ${time} UTC, so work after that is not in this record`;
  assert.ok((await run("handoff", id)).out.includes(note));
  assert.equal(JSON.parse((await run("handoff", id, "--format", "json")).out).source_verified.not_recorded, note);
  assert.equal(JSON.parse((await run("mission", "show", id, "--json")).out).service_off_since, new Date(since).toISOString());
  // What other people get says it in the text itself, and nothing is posted.
  const says = (where: string) => `Align's background service is off since ${time} UTC, so work after that is not in this ${where}`;
  for (const [argv, where] of [
    [["update", id, "--for", "team"], "update"], [["update", id, "--for", "cofounder"], "update"], [["update", id, "--for", "pr"], "receipt"], [["update", id, "--for", "jira"], "review"],
    [["sent", "--external"], "list"], [["sent", "--pending"], "list"], [["audit", "--window", "24h"], "audit"], [["audit", "--mission", id, "--pr-receipt"], "receipt"], [["audit", "--mission", id, "--rubric"], "review"],
  ] as const) assert.ok((await run(...argv)).out.includes(says(where)), argv.join(" "));
  assert.equal(JSON.parse((await run("update", id, "--for", "jira", "--json")).out).not_recorded, says("review"));
  assert.equal(JSON.parse((await run("sent", "--external", "--json")).out).not_recorded, says("list"));
  assert.match(JSON.parse((await run("audit", "--window", "24h", "--json")).out).coverage.notes[0], new RegExp(`^${says("audit")}, only its spend`));
  const post = async (command: (o: { io?: McIo } & Record<string, unknown>) => Promise<number>) => {
    let out = "", err = "";
    const io = { out: (x: string) => void (out += x), err: (x: string) => void (err += x) };
    assert.equal(await command({ ...io, io, personPresent: true, platform: "darwin", approvalPort: { platform: "darwin" }, serviceOff: { since } }), 1);
    assert.equal(out, "");
    assert.match(err, /a failed check or an edit after that may not be on record, and nothing was posted\. Start it with align supervise up/);
  };
  const env = { ALIGN_HOME: sup, HOME: root };
  await post((o) => updateCommand([id, "--for", "pr", "--post-pr", "12"], env, o as never));
  await post((o) => auditCommand(["--mission", id, "--pr-receipt", "--post-pr", "12"], env, o as never));
});

test("a store that this version's align-d has not opened yet is read like any other", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-older-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "sup", "align.db");
  const db = openDb(file);
  const now = Date.now();
  put(db, { session_id: "synthetic-store", kind: "file_edit", target: "/synthetic/repo/a.ts", at: now - 21 * MIN });
  put(db, { session_id: "synthetic-store", kind: "shell", target: "npm test", status: "error", exit_code: 1, at: now - 20 * MIN });
  const id = (db.prepare("SELECT mission_id FROM sessions").get() as { mission_id: string }).mission_id;
  db.close();
  const older = new DatabaseSync(file);
  older.exec("DROP INDEX ev_ws_checkout; DROP INDEX ev_checkout; ALTER TABLE exec_events DROP COLUMN checkout; ALTER TABLE exec_events DROP COLUMN check_dirs");
  for (const c of ["missed_calls", "missed_from", "missed_to"]) older.exec(`ALTER TABLE sessions DROP COLUMN ${c}`);
  older.close();
  for (const [argv, says] of [
    [["mission", "show", id], /npm test failed \(exit code 1\)/], [["mission", "list"], new RegExp(id)], [["handoff", id], /Last check failed \(exit 1\)/], [["update", id, "--for", "team"], /npm test/], [["update", id, "--for", "pr"], /npm test failed/],
    [["lane", "list"], /./], [["sent", "--external"], /./], [["audit", "--window", "24h"], /tests 0 passed, 1 failed/],
  ] as [string[], RegExp][]) {
    let out = "", err = "";
    assert.equal(await mcCommand(argv[0], argv.slice(1), { ALIGN_HOME: path.join(root, "sup"), HOME: root }, { out: (x) => (out += x), err: (x) => (err += x) }), 0, `${argv.join(" ")}: ${err}`);
    assert.match(out, says, argv.join(" "));
  }
});

test("a service that starts again says that it still reads until it has read the logs, and off since counts what an older version recorded", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-again-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "sup");
  const start = (tailMs: number) => startDaemon({ home, privateSocket: true, wake: null, tailMs, roots: { claudeDir: path.join(root, ".claude"), codexHome: path.join(root, ".codex"), geminiDir: path.join(root, ".gemini") }, env: { HOME: root }, blockedProbe: false });
  await (await start(3_600_000)).close();
  const db = openDb(path.join(home, "align.db"));
  db.prepare("DELETE FROM meta WHERE key LIKE 'service_%'").run();
  assert.deepEqual(await serviceOff(home), { since: null }, "an empty record");
  const now = Date.now();
  noteServiceSeen(db, now - 60 * MIN);
  assert.deepEqual(await serviceOff(home), { since: now - 60 * MIN });
  // An older align-d writes no note, but it recorded this.
  put(db, { session_id: "synthetic-older", kind: "shell", target: "npm test", at: now - 12 * MIN });
  assert.deepEqual(await serviceOff(home), { since: now - 12 * MIN });
  db.close();
  const d = await start(200);
  try {
    assert.deepEqual(await serviceOff(home), { since: now - 12 * MIN, reading: true });
    assert.match(serviceOffText({ since: now - 12 * MIN, reading: true }, now), /was off since .* UTC and still reads what happened meanwhile\. Newer work may be missing below; run this again in a few seconds\.$/);
    for (let i = 0; i < 80 && (await serviceOff(home)); i++) await new Promise((r) => setTimeout(r, 200));
    assert.equal(await serviceOff(home), null, "read once, five seconds after the start");
  } finally {
    await d.close();
  }
});

test("a stop is judged by what the session's own log holds, when the hook of the failing check was lost", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-stop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "shop");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const claude = path.join(root, ".claude");
  const log = path.join(claude, "projects", "-synthetic-shop", "synthetic-stop.jsonl");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const d = await startDaemon({ home: path.join(root, "sup"), privateSocket: true, wake: null, tailMs: 3_600_000, roots: { claudeDir: claude, codexHome: path.join(root, ".codex"), geminiDir: path.join(root, ".gemini") }, env: { HOME: root }, blockedProbe: false });
  try {
    const sup = d.ctx.layout.home, socket = d.socketPath!;
    const sid = "synthetic-stop";
    const said = (event: string, body: object) => observeHook(socket, "claude", event, JSON.stringify({ session_id: sid, cwd: repo, transcript_path: log, ...body }), null, true, event === "PreToolUse", false, sup, event === "Stop", 5_000);
    const edit = { tool_name: "Edit", tool_use_id: "e1", tool_input: { file_path: path.join(repo, "a.ts"), old_string: "a", new_string: "b" } };
    await said("SessionStart", { source: "startup" });
    await said("PostToolUse", { ...edit, tool_response: {} });
    const mission = (d.ctx.db.prepare("SELECT mission_id FROM sessions WHERE session_id = ?").get(sid) as any).mission_id as string;
    assert.equal(setVerifyCmd(d.ctx.db, mission, "npm test", "agent_cli", null, Date.now()).ok, true);
    syncProofGateFlag(d.ctx.db, sup);
    // The failing run and its result are only in the log: no hook of it arrived.
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const row = (type: string, ms: number, content: unknown) => JSON.stringify({ type, sessionId: sid, cwd: repo, timestamp: at(ms), message: { role: type, content } });
    fs.writeFileSync(log, `${row("assistant", 5, [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }])}\n${row("user", 10, [{ type: "tool_result", tool_use_id: "t1", content: "Exit code 1\nTests: 7 failed", is_error: true }])}\n`);
    await new Promise((r) => setTimeout(r, 20));
    const held = await said("Stop", {});
    assert.match(held?.mission?.stop_continue ?? "", /check command \(chosen by an agent\) failed at \d\d:\d\d after your last edit\. Last lines:\n.*Exit code 1\nTests: 7 failed/);
  } finally {
    await d.close();
  }
});

test("a handoff built before a log was read is built again, and a session waiting at its prompt is whole once its log was read", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const repo = fakeRepo("shop", "main");
  const file = path.join(base, ".claude", "projects", "-synthetic-shop", "synthetic-late.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tailer = new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
  put(db, { session_id: "synthetic-late", harness: "claude-code", capture_tier: "native", repo_root: repo, cwd: repo, kind: "file_edit", target: `${repo}/a.ts`, at: T0 });
  db.prepare("UPDATE sessions SET recorded_from = ? WHERE session_id = 'synthetic-late'").run(T0 - MIN);
  const mission = (db.prepare("SELECT mission_id FROM sessions").get() as any).mission_id as string;
  const packet = materializeHandoff(db, mission, T0 + 10 * MIN, base)!;
  assert.equal(JSON.parse(packet.packet_json).source_verified.last_check, null);
  const row = (type: string, at: number, content: unknown) => JSON.stringify({ type, sessionId: "synthetic-late", cwd: repo, timestamp: new Date(at).toISOString(), message: { role: type, content } });
  fs.writeFileSync(file, `${row("assistant", T0 + S, [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }])}\n${row("user", T0 + 2 * S, [{ type: "tool_result", tool_use_id: "t1", content: "Exit code 1\nTests: 7 failed", is_error: true }])}\n`);
  fs.utimesSync(file, new Date(T0 - 2 * MIN), new Date(T0 - 2 * MIN));
  tailer.poll(T0 + 11 * MIN);
  assert.equal((db.prepare("SELECT recorded_from FROM sessions").get() as any).recorded_from, null, "the log says nothing more from before");
  assert.equal(refreshPackets(db, T0 + 11 * MIN, { home: base }).rebuilt, 1);
  assert.equal(JSON.parse((db.prepare("SELECT packet_json FROM handoff_packets").get() as any).packet_json).source_verified.last_check.status, "error");
});

test("calls read from the log long after they were made bring no message to the session", (t) => {
  setBreakerMessages(true); // as with --steering
  t.after(() => setBreakerMessages(false));
  const sent = (late: number) => {
    const { db } = tmpDb();
    for (let i = 0; i < 8; i++) ingestEvent(db, ev({ session_id: "synthetic-loop", kind: "file_edit", target: "/synthetic/repo/a.ts", at: T0 + i * S }), T0 + i * S + late);
    return (db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages").get() as any).n as number;
  };
  assert.ok(sent(0) > 0, "as they happen, they do");
  assert.equal(sent(10 * MIN), 0);
});
