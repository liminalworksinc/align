// A ledger file that is damaged, and one that cannot be written: what Align says, where, and the way on
// (src/supervision/db/ledger-fault.ts, src/supervision/install/replace-ledger.ts). The damage is real (pages of a real
// ledger are overwritten) and the full disk is SQLite's own limit on the size of the file. Every row is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { supervise } from "../../src/supervision/cli.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { ledgerFaultOf } from "../../src/supervision/db/ledger-fault.ts";
import { openDb, openDbReadOnly, tx, type Db } from "../../src/supervision/db/open.ts";
import { replaceLedger } from "../../src/supervision/install/replace-ledger.ts";
import type { McStop } from "../../src/supervision/mc-person.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { layout } from "../../src/supervision/paths.ts";
import { seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };
const CLI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."), "src", "cli.ts");
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function place(t: test.TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  fs.mkdirSync(sup, { mode: 0o700 });
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: root, ALIGN_SUPERVISION_HOME: sup, CODEX_HOME: path.join(root, ".codex"), ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const cli = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, cwd: root, timeout: 60_000 }, (e, out, err) => resolve({ code: e ? Number(e.code ?? 1) : 0, out, err }));
  });
  return { root, sup, db: layout(sup).db, env, cli };
}

/** A ledger with rows in it, and every page after the first four overwritten. */
function damaged(file: string): void {
  const db = openDb(file);
  seedMission(db);
  seedSession(db);
  for (let i = 0; i < 400; i++) seedEvent(db, { target: `synthetic ${"x".repeat(200)} ${i}` });
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const bytes = fs.readFileSync(file);
  bytes.fill(0xa5, 4 * 4096);
  fs.writeFileSync(file, bytes);
}

const get = (socketPath: string, p: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
  http.get({ socketPath, path: p }, (res) => {
    let t = "";
    res.setEncoding("utf8").on("data", (c: string) => (t += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t) }));
  }).on("error", reject);
});

const post = (socketPath: string, p: string, body: unknown) => new Promise<{ status: number }>((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ socketPath, path: p, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
    res.resume();
    res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
  });
  req.on("error", reject);
  req.end(data);
});

test("a damaged ledger: every way in names the file, what is safe and the one command, and deletes nothing", posixOnly, async (t) => {
  const p = place(t);
  damaged(p.db);
  const before = sha(p.db);
  const words = /Align's ledger \S+align\.db is damaged.*Your code and your coding apps' own logs are other files and are not affected\..*`align supervise replace-ledger`: it moves this file aside and deletes nothing\./;
  assert.throws(() => openDb(p.db), (e: Error) => words.test(e.message) && ledgerFaultOf(e) === "damaged");
  const up = await p.cli("supervise", "up");
  assert.equal(up.code, 1);
  assert.match(up.err, words);
  const doctor = await p.cli("supervise", "doctor");
  assert.match(doctor.out, words);
  const top = await p.cli("top", "--offline", "--once");
  assert.equal(top.code, 1);
  assert.match(top.err, words);
  assert.equal(sha(p.db), before, "looking at it changes nothing");
  // Damage the service meets while it runs reaches the brief, and an agent's tool call, in the same words.
  const db = { prepare: () => { throw Object.assign(new Error("database disk image is malformed"), { errcode: 11 }); } } as unknown as Db;
  assert.match(JSON.parse((await callTool({ db, home: p.sup, mcp_session_id: null, now: 0 }, "align_brief", {})).content[0].text).message, words);
  assertNoShimRun();
});

test("damage met only when a part of the ledger is read: a command and the offline view name it, and nothing is shown as empty without a word", posixOnly, async (t) => {
  const p = place(t);
  const db = openDb(p.db);
  seedSession(db, { mission_id: seedMission(db).mission_id, last_active_at: Date.now() });
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'missions'").get() as { rootpage: number };
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const bytes = fs.readFileSync(p.db);
  fs.writeFileSync(p.db, bytes.fill(0xa5, (rootpage - 1) * 4096, rootpage * 4096));
  const words = /Align's ledger \S+align\.db is damaged.*`align supervise replace-ledger`/;
  const list = await p.cli("mission", "list");
  assert.equal(list.code, 1);
  assert.match(list.err, words);
  const top = JSON.parse((await p.cli("top", "--offline", "--json")).out);
  assert.deepEqual(top.missions, []);
  assert.match(top.warnings[0], words);
  assertNoShimRun();
});

test("align supervise replace-ledger moves a damaged ledger aside with every byte, starts a new one, and leaves a good one alone", posixOnly, async (t) => {
  const p = place(t);
  damaged(p.db);
  fs.writeFileSync(`${p.db}-wal`, "synthetic log");
  const [db, wal] = [sha(p.db), sha(`${p.db}-wal`)];
  // An agent cannot: a new ledger holds no locks.
  const agent = await p.cli("supervise", "replace-ledger");
  assert.equal(agent.code, 1);
  assert.match(agent.err, /align supervise replace-ledger can only be run by a person in their own terminal\./);
  assert.equal(sha(p.db), db);
  fs.writeFileSync(path.join(p.sup, "mission-mode.json"), JSON.stringify({ v: 1, enabled: true, allow_spawn: false, proof_id: null, changed_at: 1 }), { mode: 0o600 });
  const lines = await replaceLedger(p.sup, p.env, { personPresent: true, now: new Date(2026, 11, 23, 4, 5, 6) });
  const aside = path.join(p.sup, "align.damaged-20261223-040506.db");
  assert.equal(lines[0], `Moved the damaged ledger to ${aside} and started a new one. Nothing was deleted.`);
  assert.match(lines.join("\n"), /no locks, boundaries, guardrail rules, watches or history.*\n.*`align mission enable` again.*\nStart Align with `align open`\.$/);
  assert.deepEqual([sha(aside), sha(`${aside}-wal`)], [db, wal]);
  const fresh = openDbReadOnly(p.db)!;
  assert.equal(fresh.prepare("SELECT COUNT(*) AS n FROM sessions").get()!.n, 0);
  fresh.close();
  assert.equal(fs.statSync(p.db).mode & 0o777, 0o600);
  // A good ledger is never replaced, and neither is one in use.
  const good = sha(p.db);
  assert.deepEqual(await replaceLedger(p.sup, p.env, { personPresent: true }), [`The ledger ${p.db} is not damaged, so nothing was changed.`]);
  assert.equal(sha(p.db), good);
  const d = await startDaemon({ home: p.sup, workers: false, privateSocket: true, wake: null, blockedProbe: false, env: p.env });
  t.after(() => d.close());
  // The approval of the switch went with the old ledger, so Mission Control is off, and the commands say so too.
  const off = /Mission Control's notices are off, because its approval does not verify: Align sends none/;
  assert.match((await p.cli("status")).out, off);
  assert.match(JSON.parse((await p.cli("brief", "--json")).out).mission_note, off);
  assert.match(JSON.parse((await p.cli("top", "--offline", "--json")).out).warnings.join(), off);
  await assert.rejects(replaceLedger(p.sup, p.env, { personPresent: true }), (e: McStop) => /is running and uses the ledger/.test(e.message) && /align supervise stop/.test(e.hint));
  await assert.rejects(supervise(["replace-ledger", "now"], p.env), /Usage: align supervise replace-ledger/);
});

test("while the ledger cannot be written, the page, top, the brief and doctor say so; the line goes once it can", posixOnly, async (t) => {
  const p = place(t);
  const d = await startDaemon({ home: p.sup, workers: false, privateSocket: true, wake: null, blockedProbe: false, env: p.env });
  t.after(() => d.close());
  const db = d.ctx.db;
  const line = /Align cannot save to its ledger \S+align\.db: the disk is full\. What your agents do is not recorded until that is fixed/;
  const warnings = async () => (await get(d.socketPath!, "/ui/state")).body.warnings as string[];
  const written = () => Number(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'write_check'").get()!.n);
  assert.deepEqual((await warnings()).filter((w) => /ledger/.test(w)), []);
  assert.equal((await get(d.socketPath!, "/health")).body.ledger, null);
  assert.equal(written(), 0, "looking at a healthy ledger writes nothing to it");
  // The file may grow no further: the same SQLITE_FULL a full disk gives.
  const limit = Number(db.prepare("PRAGMA max_page_count").get()!.max_page_count);
  db.exec(`PRAGMA max_page_count = ${Number(db.prepare("PRAGMA page_count").get()!.page_count)}`);
  // An agent works on: what its hooks report is lost, and that is how the service learns of it.
  for (let i = 0; i < 40; i++) {
    const r = await post(d.socketPath!, "/hook/claude/PostToolUse", { session_id: `ses_synthetic_${i}`, cwd: p.root, tool_name: "Bash", tool_input: { command: `echo ${"x".repeat(1_500)}` }, tool_response: { stdout: "" } });
    assert.equal(r.status, 200, "a hook never fails because of it");
  }
  await new Promise((r) => setTimeout(r, 300)); // the state is kept for 250 ms
  assert.match((await warnings())[0], line);
  assert.match((await get(d.socketPath!, "/health")).body.ledger, line);
  for (const args of [["supervise", "brief"], ["supervise", "doctor"], ["top", "--once"]]) {
    const r = await p.cli(...args);
    assert.match(`${r.out}${r.err}`.replace(/ *[|│]\n[|│] */g, " "), /cannot save to its ledger/, args.join(" "));
  }
  db.exec(`PRAGMA max_page_count = ${limit}`);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  assert.equal((await get(d.socketPath!, "/health")).body.ledger, null, "a minute without a failure, and a write that works");
  db.exec("DELETE FROM meta WHERE key = 'write_check'");
  t.mock.timers.setTime(Date.now() + 61_000);
  assert.equal((await get(d.socketPath!, "/health")).body.ledger, null);
  assert.equal(written(), 0, "and it is left alone again");
  t.mock.timers.reset();
  assertNoShimRun();
});

test("with a ledger that takes no write at all, the brief is still printed, under the line that says so", posixOnly, async (t) => {
  const p = place(t);
  const d = await startDaemon({ home: p.sup, workers: false, privateSocket: true, wake: null, blockedProbe: false, env: p.env });
  t.after(() => d.close());
  const db = d.ctx.db;
  const at = Date.now() - 60_000;
  seedSession(db, { mission_id: seedMission(db).mission_id, last_active_at: at });
  seedEvent(db, { ts: at });
  const good = await p.cli("brief");
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /relay-refactor/);
  // Every write fails, also the smallest: what a disk filled to its last byte gives (there with SQLITE_FULL).
  db.exec("PRAGMA query_only = 1");
  const line = /Align cannot save to its ledger \S+align\.db: Align may not write to it\./;
  const now = await p.cli("brief");
  assert.deepEqual([now.code, now.err], [0, ""]);
  assert.match(now.out, line);
  assert.match(now.out, /relay-refactor/, "and the brief below it");
  const json = JSON.parse((await p.cli("brief", "--json")).out);
  assert.match(json.ledger_note, line);
  assert.ok(json.workstreams.length > 0);
  db.exec("PRAGMA query_only = 0");
  assertNoShimRun();
});
