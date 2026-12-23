#!/usr/bin/env node
// Server data checks that need volume or exact times: the real domain modules, migrations and SQLite transactions on
// synthetic data, without a Next build or a listener (loaded as scripts/test-budgets.mjs loads them).
//   node scripts/test-server-load.mjs
// ALIGN_LOAD_SESSIONS sets how many shared sessions the live stream check uses (default 5000). The longest block it
// may see is ALIGN_LOAD_MAX_BLOCK_MS (default 1500, so that a slow shared CI runner passes); it prints what it measured.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";

const BASE = new URL("../", import.meta.url).href;
const fixtures = new Map([
  [`${BASE}lib/secret.ts`, 'export const secret = () => "server-load-test-secret"; export const signPayload = () => "test";'],
  [`${BASE}lib/v2/captcha.ts`, 'export const requireCaptcha = () => { throw new Error("unused test dependency"); }; export const captchaPlugin = () => ({ id: "unused" });'],
]);
const SIGN_IN = 'import { webAuth } from "./http";';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^next\/[a-z]+$/.test(specifier)) return nextResolve(`${specifier}.js`, context);
    if (specifier.startsWith("@/")) return nextResolve(`${BASE}${specifier.slice(2)}${path.extname(specifier) ? "" : ".ts"}`, context);
    if (specifier.startsWith(".") && context.parentURL?.startsWith(`${BASE}lib/`)) {
      const url = new URL(specifier, context.parentURL);
      if (!path.extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (fixtures.has(url)) return { format: "module", source: fixtures.get(url), shortCircuit: true };
    if (url.endsWith(".json") && url.startsWith(`${BASE}lib/`)) return { format: "module", source: `export default ${readFileSync(new URL(url), "utf8")};`, shortCircuit: true };
    if (url === `${BASE}lib/v2/errors.ts`) {
      const source = readFileSync(new URL(url), "utf8").replaceAll("public ", "").replace("super(message ?? code);", "super(message ?? code); Object.assign(this, { status, code, extra });");
      return { format: "module-typescript", source, shortCircuit: true };
    }
    if (url === `${BASE}lib/v2/live.ts`) {
      // Only the browser sign-in is replaced: the request names its person.
      const source = readFileSync(new URL(url), "utf8");
      assert.ok(source.includes(SIGN_IN), "live.ts reads the sign-in from ./http");
      return { format: "module-typescript", source: source.replace(SIGN_IN, 'const webAuth = async (req) => ({ kind: "web", user: { id: req.headers.get("x-test-user") } }) as never;'), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const db = await import("../lib/v2/db.ts");
const live = await import("../lib/v2/live.ts");
const { goalActivity, goalsActivity } = await import("../lib/v2/goal-activity.ts");
const { listAgents } = await import("../lib/v2/agents.ts");
const sessions = await import("../lib/v2/sessions.ts");
const { createAlignment } = await import("../lib/v2/alignments.ts");
const { confirmParent, newGoalVersion } = await import("../lib/v2/goals.ts");
const { directivesFor, recordReceipt } = await import("../lib/v2/directives.ts");
const { actOnChangeRequest, createChangeRequest } = await import("../lib/v2/changes.ts");
const { valueView } = await import("../lib/v2/value.ts");
const { getHold, holdGoal, listRequests, releaseGoal } = await import("../lib/v2/requests.ts");
const { memberPrincipal, setMemberRole } = await import("../lib/v2/workspaces.ts");
const { actOnAsk } = await import("../lib/v2/asks.ts");
const { spend } = await import("../lib/v2/spend.ts");
const { budgetBurn } = await import("../lib/v2/budgets.ts");
const { allocation, feedAllocation } = await import("../lib/v2/allocation.ts");
const { goalsFeed } = await import("../lib/v2/goals.ts");
const { startup } = await import("../lib/startup.ts");
const { goalListReview } = await import("../lib/v2/goal-list-review.ts");
const { buildReport } = await import("../lib/v2/metrics-core.mts");
const { recordSnapshot } = await import("../lib/v2/evidence.ts");
const retention = await import("../lib/v2/retention-core.mts");

const W = "ws_load";
const DAY = 86_400_000;
const iso = (t) => new Date(t).toISOString();
const pad = (p, i, n = 43) => `${p}${i}`.padEnd(n, "_");
const pp = (who) => memberPrincipal(W, who);
const refused = (fn, status, code) => assert.rejects(async () => fn(), (e) => e.status === status && (!code || e.code === code));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "align-server-load-"));
  const previous = { HOSTED: process.env.HOSTED, ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR };
  process.env.HOSTED = "";
  process.env.ALIGN_DATA_DIR = dir;
  try {
    db.exec("CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY); CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT); CREATE TABLE ba_verification (id TEXT PRIMARY KEY, expiresAt TEXT)");
    db.migrate();
    await fn();
    assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
    passed++;
    console.log(`PASS  server-load: ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  server-load: ${name}\n${e.stack ?? e}`);
  } finally {
    globalThis.__alignV2Db?.domain.close();
    globalThis.__alignV2Db?.auth.close();
    delete globalThis.__alignV2Db;
    delete globalThis.__alignV2Touches;
    delete globalThis.__alignLive;
    delete globalThis.__alignWeekSums;
    for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- synthetic rows ----

function workspace(people, at) {
  db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at, is_sample) VALUES (?, 'Load', ?, ?, 0)", W, people[0][0], at);
  for (const [who, role] of people) {
    db.run("INSERT INTO ba_user VALUES (?, ?, ?)", who, who, `${who}@example.test`);
    db.run("INSERT INTO v2_members VALUES (?, ?, ?, ?)", W, who, role, at);
    db.run("INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES (?, ?, 'Test device', 'test key', ?)", `dv_${who}`, who, at);
    db.run("INSERT INTO v2_device_grants VALUES (?, ?)", `dv_${who}`, W);
  }
}
const device = (who) => ({ kind: "device", deviceId: `dv_${who}`, deviceName: "Test device", user: { id: who, name: who, email: `${who}@example.test` }, grants: new Set([W]) });
function goal(id, owner, at, { visibility = "workspace", team = null } = {}) {
  db.run("INSERT INTO v2_goals (id, ws_id, owner_id, pod_id, visibility, version, title, measures_json, anchors_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, '[]', '{}', 'active', ?, ?)", id, W, owner, team, visibility, `Goal ${id}`, at, at);
  db.run("INSERT INTO v2_goal_versions (ws_id, goal_id, version, title, measures_json, anchors_json, status, content_hash, created_by, created_at) VALUES (?, ?, 1, ?, '[]', '{}', 'active', 'h', ?, ?)", W, id, `Goal ${id}`, owner, at);
}
function session(key, who, at, { goalId = null, state = "shared", updated = at, origin = null } = {}) {
  db.run("INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, started_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'codex', ?, ?, ?, ?, ?)", W, key, who, `dv_${who}`, "r".repeat(43), at, state, at, updated);
  const epoch = `ep_${key.slice(0, 25)}`;
  db.run("INSERT INTO v2_epochs (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, cause, origin, authority, created_at) VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?)", W, key, epoch, goalId, goalId ? 1 : null, at, origin, goalId ? "own" : "none", at);
  return epoch;
}
const wireRow = (key, epoch, ts, more = {}) => ({
  request_key: pad(key, "", 24), epoch_id: epoch, ts, model: "test-model", query_source: "main", input: 10, output: 5, cache_read: 0, cache_write_5m: 0,
  cache_write_1h: 0, cache_write_unsplit: 0, basis: "estimated_list_usd", est_list_usd_micros: 100, price_table_version: "test", source: "otel", ...more,
});
function usage(key, epoch, n, ts, more = {}) {
  const r = wireRow(`rq${n}`, epoch, ts, more);
  const cols = Object.keys(r);
  db.run(`INSERT INTO v2_usage (ws_id, session_key, ${cols.join(", ")}, received_at) VALUES (?, ?, ${cols.map(() => "?").join(", ")}, ?)`, W, key, ...cols.map((c) => r[c]), ts);
}

/** An ask of `team`, recorded by `who`, with `times` mentions of it coming up again. */
function ask(id, team, who, at, times = 0) {
  db.run("INSERT INTO v2_asks (id, ws_id, team_id, text, created_by, source_kind, source_date, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'manual', ?, 'open', ?, ?)", id, W, team, `Ask ${id}`, who, at.slice(0, 10), at, at);
  for (let n = 1; n <= times; n++) db.run("INSERT INTO v2_ask_mentions (ws_id, ask_id, n, date, text, source_title, added_by, added_at) VALUES (?, ?, ?, ?, 'Again', 'Review', ?, ?)", W, id, n, at.slice(0, 10), who, at);
}

/** 25 people, 5 teams, 120 goals (every tenth private), 1000 asks and `count` shared sessions over a year that nobody
 *  ended, as real ones are left; the newest 1 in 100 are at work now. */
async function seedMany(count, perSession) {
  const now = Date.now();
  const at = iso(now - 380 * DAY);
  let seed = 7;
  const pick = (n) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * n);
  await db.tx(() => {
    workspace(Array.from({ length: 25 }, (_, i) => [`u${i}`, i < 2 ? "owner" : "member"]), at);
    for (let t = 0; t < 5; t++) db.run("INSERT INTO v2_pods (id, ws_id, name, created_at) VALUES (?, ?, ?, ?)", `pod${t}`, W, `Team ${t}`, at);
    for (let i = 0; i < 25; i++) db.run("INSERT INTO v2_pod_members VALUES (?, ?, ?, ?, ?)", W, `pod${i % 5}`, `u${i}`, i < 5 ? "lead" : "member", at);
    for (let g = 0; g < 120; g++) goal(`g${g}`, `u${g % 25}`, at, { team: `pod${g % 5}`, visibility: g % 10 === 0 ? "private" : "workspace" });
    for (let i = 0; i < 1000; i++) ask(`ask_${i}`, `pod${i % 5}`, `u${pick(25)}`, at, 3);
    for (let i = 0; i < count; i++) {
      const recent = i >= count - Math.ceil(count / 100);
      const start = recent ? now - 3600_000 : now - Math.floor((1 - i / count) * 365 * DAY) - 4 * 3600_000;
      const key = pad("s", i);
      const g = pick(5) ? `g${pick(120)}` : null;
      const epoch = session(key, `u${pick(25)}`, iso(start), { goalId: g });
      for (let n = 0; n < perSession; n++) usage(key, epoch, n, iso(start + (n * (recent ? 3500_000 : 3 * 3600_000)) / perSession), { input: 1000 + pick(5000), model: `model-${i % 3}` });
      if (i % 5 === 0) {
        const d = `dir_${String(i).padStart(24, "a").replace(/\d/g, (c) => "abcdefghij"[c])}`;
        db.run("INSERT INTO v2_directives (id, ws_id, kind, created_at) VALUES (?, ?, 'stop', ?)", d, W, iso(start));
        db.run("INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES (?, ?, ?)", W, d, key);
        db.run("INSERT INTO v2_receipts (ws_id, directive_id, session_key, state, at, recorded_at) VALUES (?, ?, ?, 'received', ?, ?)", W, d, key, iso(start), iso(start));
      }
      if (recent) for (let n = 0; n < 20; n++) db.run("INSERT INTO v2_activity (ws_id, session_key, user_id, goal_id, repo_id, kind, path_hash, at, expires_at) VALUES (?, ?, 'u0', ?, 'repo', 'edit', ?, ?, ?)", W, key, g, `h${n}`, iso(now - 60_000), iso(now + DAY));
    }
  });
}

const SESSIONS = Number(process.env.ALIGN_LOAD_SESSIONS || 5000);
const MAX_BLOCK = Number(process.env.ALIGN_LOAD_MAX_BLOCK_MS || 1500);

await test(`one write with ${SESSIONS} shared sessions and 10 open streams keeps the server answering`, async () => {
  await seedMany(SESSIONS, 12);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let worst = 0;
  let busy = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const n = performance.now();
    worst = Math.max(worst, n - last);
    if (n - last > 10) busy += n - last;
    last = n;
  }, 5);
  const reset = async () => { await wait(20); worst = 0; busy = 0; };
  const streams = [];
  const events = Array.from({ length: 10 }, () => 0);
  try {
    await reset();
    // Both owners (one with two tabs) and seven members.
    for (const [i, who] of ["u0", "u0", "u1", "u5", "u6", "u7", "u8", "u9", "u10", "u11"].entries()) {
      const ac = new AbortController();
      streams.push(ac);
      await wait(0); // each tab opens in a request of its own
      const res = await live.openStream(new Request("http://localhost/", { headers: { "x-test-user": who }, signal: ac.signal }), W);
      void (async () => { for await (const chunk of res.body) if (new TextDecoder().decode(chunk).includes("event: change")) events[i]++; })().catch(() => {});
    }
    await wait(30);
    console.log(`TIME  server-load: opening 10 streams blocked at most ${worst.toFixed(0)} ms at a time, ${busy.toFixed(0)} ms in all`);
    await reset();
    const busyKey = db.get("SELECT session_key AS k, user_id AS u FROM v2_sessions WHERE ws_id = ? AND user_id = 'u5' ORDER BY started_at DESC LIMIT 1", W);
    await sessions.setAgentStop(pp("u5"), busyKey.k, true);
    const until = performance.now() + 60_000;
    while (events.some((n, i) => !n && i < 4) && performance.now() < until) await wait(10);
    await wait(100);
    console.log(`TIME  server-load: one write blocked at most ${worst.toFixed(0)} ms at a time, ${busy.toFixed(0)} ms in all`);
    assert.deepEqual(events.slice(0, 4), [1, 1, 1, 1], "each owner and the session's person hear of the stop once");
    assert.ok(worst < MAX_BLOCK, `one write blocked the server for ${worst.toFixed(0)} ms`);
  } finally {
    for (const ac of streams) ac.abort();
    clearInterval(beat);
  }
  await wait(10);
  assert.equal(live.liveStats().streams, 0);
});

const PLAN = `EXPLAIN QUERY PLAN `;
/** Every SQL statement `fn` prepares, by catching prepare() on the open database. */
function statements(fn) {
  const { domain, stmts } = db.openDb();
  stmts.clear();
  const seen = [];
  const prepare = domain.prepare.bind(domain);
  domain.prepare = (sql) => (seen.push(sql), prepare(sql));
  try {
    fn();
  } finally {
    delete domain.prepare;
    stmts.clear();
  }
  return seen;
}
/** How SQLite carries out every statement of `fn`: none of its steps may be `never`. */
function noStep(what, never, why, fn) {
  const seen = statements(fn);
  assert.ok(seen.length, `${what} reads`);
  for (const sql of seen) {
    const places = [...sql.matchAll(/\?(\d*)/g)];
    const n = places.some((m) => m[1]) ? Math.max(...places.map((m) => Number(m[1]))) : places.length;
    for (const row of db.all(PLAN + sql, ...Array(n).fill(null))) assert.doesNotMatch(row.detail, never, `${what} ${why}:\n${sql}`);
  }
}
/** No statement may look for the newest usage of each session (or goal) by walking the workspace's usage by time: a
 *  search of v2_usage_ws_ts with no bound on ts. */
const noUsageWalk = (what, fn) => noStep(what, /v2_usage_ws_ts \(ws_id=\?\)/, "walks the workspace's usage", fn);

await test("the newest usage of a session or goal is never found by walking the workspace's usage", async () => {
  await seedMany(40, 2);
  noUsageWalk("presence", () => live.presenceFor(pp("u5")));
  noUsageWalk("every goal's activity", () => goalsActivity(pp("u5")));
  noUsageWalk("one goal's activity", () => goalActivity(pp("u5"), "g5"));
  noUsageWalk("a change request's snapshot", () => recordSnapshot(W, "g5", iso(Date.now())));
});

await test("what a computer reads before every prompt does not grow with the messages its workspace was ever sent", async () => {
  const at = await small();
  const [mine, others, sent] = [300, 100, 150];
  await db.tx(() => {
    for (let i = 0; i < mine + others; i++) session(pad("k", i), i < mine ? "ann" : "bob", at, { goalId: "g_open" });
    for (let n = 0; n < sent; n++) {
      db.run("INSERT INTO v2_directives (id, ws_id, kind, created_at) VALUES (?, ?, 'resume', ?)", `dir_${n}`, W, at);
      // The last one goes to the other person only.
      for (let i = n < sent - 1 ? 0 : mine; i < mine + others; i++) db.run("INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES (?, ?, ?)", W, `dir_${n}`, pad("k", i));
    }
  });
  const read = (cursor, limit) => directivesFor(device("ann"), cursor, limit).map((d) => [d.id, d.session_keys.length]);
  assert.deepEqual(read(sent), []);
  assert.deepEqual(read(sent - 3), [["dir_147", mine], ["dir_148", mine]], "what came since, only to this computer's sessions, oldest first");
  assert.deepEqual(read(0, 2), [["dir_0", mine], ["dir_1", mine]]);
  assert.equal(read(0).length, 100);
  for (const cursor of [0, sent - 3]) noStep(`a computer's messages after ${cursor}`, /directive_targets.* \(ws_id=\?\)/, "walks every message of the workspace", () => directivesFor(device("ann"), cursor));
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) read(sent - 1);
  console.log(`TIME  server-load: with ${mine} sessions and ${sent * (mine + others)} deliveries in the workspace, one read of nothing new took ${((performance.now() - t0) / 20).toFixed(1)} ms`);
});

/** An owner, two members, a private goal of the first member's and a goal everyone reads. */
async function small(now = Date.now()) {
  const at = iso(now - 30 * DAY);
  await db.tx(() => {
    workspace([["owner", "owner"], ["ann", "member"], ["bob", "member"]], at);
    goal("g_open", "owner", at);
    goal("g_ann", "ann", at, { visibility: "private" });
  });
  return at;
}

await test("presence and goal activity count what Align heard from the agents, from each kind of news", async () => {
  const now = Date.now();
  await small(now);
  const old = iso(now - 20 * DAY);
  const recent = iso(now - 60_000);
  const keys = Object.fromEntries(["silent", "usage", "work", "told", "asked", "answered", "future", "held", "stopped", "released", "resumed", "web", "past"].map((n) => [n, pad(n, "")]));
  await db.tx(() => {
    const epochs = Object.fromEntries(Object.entries(keys).map(([n, k]) => (goal(`g_${n}`, "owner", old), [n, session(k, "bob", old, { goalId: `g_${n}` })])));
    usage(keys.silent, epochs.silent, 1, old);
    usage(keys.usage, epochs.usage, 2, recent);
    usage(keys.future, epochs.future, 3, iso(now + 40 * DAY)); // stored before uploads refused it
    db.run("INSERT INTO v2_activity (ws_id, session_key, user_id, goal_id, repo_id, kind, path_hash, at, expires_at) VALUES (?, ?, 'bob', 'g_work', 'repo', 'edit', 'h', ?, ?)", W, keys.work, recent, iso(now + DAY));
    // The computer of a finished session confirms what is sent to it, a release and a resume even as applied, and a page
    // can change it: none of that is its agent.
    for (const [n, kind, came, ...states] of [
      ["told", "goal_version", recent, "received", "applied"],
      ["asked", "request", recent, "received", "declined"],
      ["answered", "answer", recent, "received", "applied"],
      ["held", "hold", recent, "received", "enforced"],
      ["stopped", "stop", recent, "received", "enforced"],
      ["released", "release", recent, "received", "applied"],
      ["resumed", "resume", recent, "received", "applied"],
      ["past", "goal_version", old, "received", "applied"],
    ]) {
      db.run("INSERT INTO v2_directives (id, ws_id, kind, created_at) VALUES (?, ?, ?, ?)", `dir_${n}`, W, kind, old);
      db.run("INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES (?, ?, ?)", W, `dir_${n}`, keys[n]);
      for (const state of states) db.run("INSERT INTO v2_receipts (ws_id, directive_id, session_key, state, at, recorded_at) VALUES (?, ?, ?, ?, ?, ?)", W, `dir_${n}`, keys[n], state, came, came);
    }
    db.run("UPDATE v2_sessions SET updated_at = ?, agent_stopped = 1 WHERE session_key = ?", recent, keys.web);
  });
  const heard = (who) => live.presenceFor(pp(who)).map((g) => [g.goal_id, g.working, g.mine.length]).sort();
  const atWork = ["g_answered", "g_asked", "g_told", "g_usage", "g_work"];
  assert.deepEqual(heard("bob"), atWork.map((g) => [g, 1, 1]), "not the silent one, nor one kept alive by usage dated next month or by its computer");
  assert.deepEqual(heard("ann"), atWork.map((g) => [g, 1, 0]));
  const { goals } = goalsActivity(pp("ann"));
  assert.equal(goals.length, 15);
  const { sessions: on, active_now, last_activity_at } = goalActivity(pp("ann"), "g_usage");
  assert.deepEqual([on, active_now, last_activity_at], [1, 1, recent]);
  assert.equal(goalActivity(pp("ann"), "g_silent").active_now, 0);
  assert.equal(goalActivity(pp("ann"), "g_released").active_now, 0);
  const list = listAgents(pp("bob"), { older: 50 });
  const last = Object.fromEntries([...list.agents, ...list.older].map((a) => [a.session_key, a.last_heard]));
  assert.deepEqual([last[keys.told], last[keys.released], last[keys.resumed]], [recent, old, old], "the Agents page reads the same news");
});

await test("after a new version, presence, the goal's senders and each person see which sessions still have the older one", async () => {
  const now = Date.now();
  await small(now);
  const [a, b, quiet, late] = ["a", "b", "quiet", "late"].map((n) => pad(n, ""));
  await db.tx(() => {
    session(a, "ann", iso(now - 60_000), { goalId: "g_open" });
    session(b, "bob", iso(now - 60_000), { goalId: "g_open" });
    session(quiet, "bob", iso(now - 3 * 3_600_000), { goalId: "g_open" }); // finished hours ago, still shared
  });
  const plan = (who) => live.presenceFor(pp(who)).find((g) => g.goal_id === "g_open")?.plan;
  const received = (who) => live.presenceFor(pp(who)).find((g) => g.goal_id === "g_open")?.received;
  const rows = (who) => Object.fromEntries((listRequests(pp(who), "g_open").sessions ?? []).map((s) => [s.session_key, [s.version, s.reach, s.heard]]));
  const mine = (who, key) => sessions.mySessions(pp(who)).find((s) => s.session_key === key).plan;
  const sent = () => db.get("SELECT id FROM v2_directives WHERE kind = 'goal_version' ORDER BY seq DESC LIMIT 1").id;
  const receipt = (who, key, state, id = sent()) => recordReceipt(device(who), id, key, state, iso(Date.now()));
  assert.deepEqual(plan("ann"), { version: 1, have: 2, older: [] });

  // Version 2 is out: nobody has it. A receipt that the machine has it is not the agent having it.
  await newGoalVersion(pp("owner"), "g_open", { version: 1, title: "Ship the export without email addresses" });
  assert.deepEqual(plan("ann"), { version: 2, have: 0, older: [{ version: 1, sessions: 2 }] });
  // It is counted, though, so the open page of whoever launched it learns that a computer confirmed the version.
  assert.equal(received("bob"), 0);
  await receipt("ann", a, "received");
  assert.equal(received("bob"), 1);
  await receipt("bob", quiet, "received"); // Bob's computer confirms it for each session it ever shared
  assert.equal(received("bob"), 1, "a finished one is not counted");
  assert.deepEqual(plan("bob"), { version: 2, have: 0, older: [{ version: 1, sessions: 2 }] }, "the finished one is not at work on the old version");
  assert.deepEqual(rows("owner"), { [a]: [1, "received", true], [b]: [1, "sent", true], [quiet]: [1, "received", false] });
  assert.deepEqual(mine("ann", a), { version: 1, reach: "received" });
  await receipt("ann", a, "applied");
  assert.deepEqual(plan("bob"), { version: 2, have: 1, older: [{ version: 1, sessions: 1 }] });
  assert.equal(received("bob"), 0);
  assert.deepEqual(rows("owner"), { [a]: [2, "in_context", true], [b]: [1, "sent", true], [quiet]: [1, "received", false] });
  assert.deepEqual([mine("ann", a), mine("bob", b), mine("bob", quiet)], [{ version: 2, reach: "in_context" }, { version: 1, reach: "sent" }, { version: 1, reach: "received" }]);

  // A session bound after the launch starts on version 2. One more version: each older one is counted on its own.
  await db.tx(() => {
    session(late, "ann", iso(Date.now()), { goalId: "g_open" });
    db.run("UPDATE v2_epochs SET goal_version_at_start = 2 WHERE session_key = ?", late);
  });
  assert.deepEqual(plan("owner"), { version: 2, have: 2, older: [{ version: 1, sessions: 1 }] });
  const second = sent();
  await newGoalVersion(pp("owner"), "g_open", { version: 2, title: "Ship the export on Friday" });
  assert.deepEqual(plan("owner"), { version: 3, have: 0, older: [{ version: 2, sessions: 2 }, { version: 1, sessions: 1 }] });
  await receipt("bob", b, "applied"); // it missed version 2 and got version 3
  await receipt("bob", b, "applied", second); // version 2's own receipt, late: it takes nothing back
  assert.deepEqual(plan("owner"), { version: 3, have: 1, older: [{ version: 2, sessions: 2 }] });
  await newGoalVersion(pp("owner"), "g_open", { version: 3, title: "Ship the export on Monday" });
  assert.deepEqual(plan("owner"), { version: 4, have: 0, older: [{ version: 3, sessions: 1 }, { version: 2, sessions: 2 }] }, "the newest first");

  // Another person's session is a count only, and a viewer gets none of it (founder ruling 2026-11-11).
  const seen = live.presenceFor(pp("ann")).find((g) => g.goal_id === "g_open");
  assert.deepEqual(seen.mine.map((m) => [m.version, m.reach]), [[2, "sent"], [2, "sent"]]);
  assert.ok(![b, "bob"].some((x) => JSON.stringify(seen).includes(x)));
  assert.equal(listRequests(pp("ann"), "g_open").sessions, null, "someone who can't send to the goal gets no list");
  await setMemberRole(pp("owner"), "ann", "viewer");
  assert.deepEqual(live.presenceFor(pp("ann")), []);
});

await test("a session is said to have a version only when its agent was given it, whatever the goal was at when it was bound", async () => {
  const now = Date.now();
  await small(now);
  await newGoalVersion(pp("owner"), "g_open", { version: 1, title: "Ship the export without email addresses" });
  const names = ["older_cli", "told", "untold", "behind", "ahead", "past"];
  const keys = Object.fromEntries(names.map((n) => [n, pad(n, "")]));
  await db.tx(() => names.forEach((n) => session(keys[n], "owner", iso(now - (n === "past" ? 3 * 3_600_000 : 60_000)))));
  const bind = (n, more = {}) =>
    sessions.openBindingEpoch(pp("owner"), device("owner"), keys[n], { epoch_id: pad(`ep_new_${n}`, "", 28), goal_id: "g_open", starts_at: iso(n === "past" ? now - 2 * 3_600_000 : Date.now()), cause: "manual", ...more });
  const sent = (n) =>
    db.all("SELECT d.id, json_extract(d.goal_json, '$.version') AS version, (SELECT COUNT(*) FROM v2_directive_targets o WHERE o.directive_id = d.id) AS sessions FROM v2_directives d JOIN v2_directive_targets t ON t.directive_id = d.id WHERE d.kind = 'goal_version' AND t.session_key = ? ORDER BY d.seq", keys[n]);
  const has = (n) => {
    const { version, reach } = sessions.mySessions(pp("owner")).find((s) => s.session_key === keys[n]).plan;
    const row = listRequests(pp("owner"), "g_open").sessions.find((s) => s.session_key === keys[n]);
    assert.deepEqual([row.version, row.reach], [version, reach], `${n}: the goal page and the session's own page agree`);
    return [version, reach];
  };
  const receipt = (n, state) => recordReceipt(device("owner"), sent(n)[0].id, keys[n], state, iso(Date.now()));

  // An older CLI does not say what its agent has: as before, the version the goal was at.
  assert.equal((await bind("older_cli")).goal_version_at_start, 2);
  assert.equal((await bind("told", { in_context: 2 })).goal_version_at_start, 2);
  for (const n of ["older_cli", "told"]) assert.deepEqual([has(n), sent(n)], [[2, "in_context"], []], n);

  // Shared from a terminal: its agent has heard nothing, so it is sent the version like a launch, on its own.
  const once = { in_context: null, starts_at: iso(Date.now()) };
  await bind("untold", once);
  assert.deepEqual(sent("untold").map((d) => [d.version, d.sessions]), [[2, 1]]);
  assert.deepEqual(has("untold"), [null, "sent"]);
  await bind("untold", once);
  assert.equal(sent("untold").length, 1, "the same period sent twice is one period and one message");
  await receipt("untold", "received");
  assert.deepEqual(has("untold"), [null, "received"]);
  await receipt("untold", "applied");
  assert.deepEqual(has("untold"), [2, "in_context"]);

  // Opened without a connection, from the copy of version 1 on its machine.
  assert.equal((await bind("behind", { in_context: 1 })).goal_version_at_start, 1);
  assert.deepEqual([has("behind"), sent("behind").map((d) => d.version)], [[1, "sent"], [2]]);
  await receipt("behind", "applied");
  assert.deepEqual(has("behind"), [2, "in_context"]);

  // A version this server does not have (it was restored from a backup) is not taken from a session.
  assert.equal((await bind("ahead", { in_context: 7 })).goal_version_at_start, 2);
  for (const bad of [-1, 1.5, "2", true]) await refused(() => bind("ahead", { epoch_id: pad("ep_bad", "", 28), in_context: bad }), 400, "bad_request");

  // A finished session shared afterwards: not at work, and its agent has nothing until it is taken up again.
  await bind("past", { in_context: null, origin: "past_import" });
  await receipt("past", "received");
  assert.deepEqual(has("past"), [null, "received"]);
  const plan = () => live.presenceFor(pp("owner")).find((g) => g.goal_id === "g_open").plan;
  assert.deepEqual(plan(), { version: 2, have: 4, older: [{ version: null, sessions: 1 }] }, "the finished session is not counted among those at work");
  await receipt("past", "applied");
  assert.deepEqual(plan(), { version: 2, have: 5, older: [{ version: null, sessions: 1 }] }, "taken up again, it is");

  // The next launch reaches them all, and a session sent its version on its own counts what it is told as any other.
  await newGoalVersion(pp("owner"), "g_open", { version: 2, title: "Ship the export on Friday" });
  assert.deepEqual([has("untold"), has("behind"), has("told")], [[2, "sent"], [2, "sent"], [2, "sent"]]);
  assert.equal(sent("untold").length, 2);

  // Bound to no goal, or away and back: what was recorded for the period before says nothing about this one.
  await bind("untold", { epoch_id: pad("ep_none", "", 28), goal_id: null });
  assert.equal(sent("untold").length, 2);
  await bind("untold", { epoch_id: pad("ep_back", "", 28), in_context: null });
  assert.deepEqual([has("untold"), sent("untold").map((d) => d.version)], [[2, "sent"], [2, 3, 3]]);
});

await test("a launched request's delivery is its launch's own: a session that joins later adds nothing to it", async () => {
  const now = Date.now();
  await small(now);
  const [early, late] = ["early", "late"].map((n) => pad(n, ""));
  await db.tx(() => [early, late].forEach((k) => session(k, "owner", iso(now - 60_000))));
  const join = (key, more) =>
    sessions.openBindingEpoch(pp("owner"), device("owner"), key, { epoch_id: pad(`ep_new_${key.slice(0, 5)}`, "", 28), goal_id: "g_open", starts_at: iso(Date.now()), cause: "manual", ...more });
  const launched = async (version, title) => {
    const { id } = await createChangeRequest(pp("ann"), "g_open", { base_version: version, changes: { title }, reason: "From the review" });
    await actOnChangeRequest(pp("owner"), "g_open", id, "approve_and_launch", { revision: 1 });
    return () => valueView(pp("owner"), "g_open", id).delivery;
  };
  const first = await launched(1, "Ship the export without email addresses");
  assert.equal(first(), null, "nobody was on the goal");
  assert.equal((await join(early, { in_context: null })).goal_version_at_start, 2);
  assert.equal(first(), null, "sent to one that joined, not by the launch");
  const second = await launched(2, "Ship the export on Friday");
  assert.deepEqual(second(), { sessions: 1, received: 0, applied: 0 });
  await join(late, { in_context: 1 });
  assert.deepEqual(second(), { sessions: 1, received: 0, applied: 0 });
});

await test("on a goal on hold, presence counts a session as on hold once its computer confirmed it, as the banner does", async () => {
  const now = Date.now();
  await small(now);
  const [a, b] = ["a", "b"].map((n) => pad(n, ""));
  await db.tx(() => {
    session(a, "ann", iso(now - 60_000), { goalId: "g_open" });
    session(b, "bob", iso(now - 60_000), { goalId: "g_open" });
  });
  const line = (who) => {
    const p = live.presenceFor(pp(who)).find((g) => g.goal_id === "g_open");
    return [p.on_hold, p.working, p.paused, p.mine.map((m) => m.state)];
  };
  const receipt = (state) => recordReceipt(device("ann"), db.get("SELECT id FROM v2_directives WHERE kind = 'hold' ORDER BY seq DESC LIMIT 1").id, a, state, iso(Date.now()));
  assert.deepEqual(line("ann"), [false, 2, 0, ["working"]]);
  await holdGoal(pp("owner"), "g_open", { reason: "Wait" });
  assert.deepEqual(line("ann"), [true, 2, 0, ["working"]], "no computer has confirmed the hold");
  await receipt("received");
  assert.deepEqual(line("ann"), [true, 2, 0, ["working"]], "to have received it is not to have the tools blocked");
  await receipt("enforced");
  assert.deepEqual([line("ann"), line("bob")], [[true, 1, 1, ["paused"]], [true, 1, 1, ["working"]]]);
  assert.equal(getHold(pp("ann"), "g_open").agents.has, 1, "the banner's number");
  await releaseGoal(pp("owner"), "g_open");
  await holdGoal(pp("owner"), "g_open", {});
  assert.deepEqual(line("ann"), [true, 2, 0, ["working"]], "the next hold starts from none");
});

await test("streams that share a read never tell a reader of a goal they can't read", async () => {
  await small();
  const key = pad("private", "");
  await db.tx(() => session(key, "ann", iso(Date.now() - 60_000), { goalId: "g_ann" }));
  const stops = [];
  const texts = {};
  const open = async (who) => {
    const ac = new AbortController();
    stops.push(ac);
    texts[who] = "";
    const res = await live.openStream(new Request("http://localhost/", { headers: { "x-test-user": who }, signal: ac.signal }), W);
    void (async () => { for await (const chunk of res.body) texts[who] += new TextDecoder().decode(chunk); })().catch(() => {});
  };
  try {
    for (const who of ["ann", "bob", "owner"]) await open(who);
    await sessions.setAgentStop(pp("ann"), key, true);
    await new Promise((r) => setTimeout(r, 400));
  } finally {
    for (const ac of stops) ac.abort();
  }
  assert.match(texts.ann, /event: change/);
  assert.match(texts.ann, /g_ann/);
  assert.match(texts.owner, /event: change/, "the owner's list of everyone's sessions moved");
  for (const who of ["bob", "owner"]) assert.doesNotMatch(texts[who], /g_ann|private_/, `${who} hears nothing of the goal or session`);
  assert.doesNotMatch(texts.bob, /event: change/);
});

await test("streams hear of asks from one read of them, and only of asks their reader can read (LIM-2516)", async () => {
  const at = await small();
  await db.tx(() => {
    for (const team of ["pod_ann", "pod_bob"]) db.run("INSERT INTO v2_pods (id, ws_id, name, created_at) VALUES (?, ?, ?, ?)", team, W, team, at);
    db.run("INSERT INTO v2_pod_members VALUES (?, 'pod_ann', 'ann', 'member', ?)", W, at);
    db.run("INSERT INTO v2_pod_members VALUES (?, 'pod_bob', 'bob', 'member', ?)", W, at);
    ask("ask_ann", "pod_ann", "ann", at, 1);
    ask("ask_bob", "pod_bob", "bob", at, 1);
  });
  const stops = [];
  const texts = {};
  const { domain, stmts } = db.openDb();
  const prepare = domain.prepare.bind(domain);
  let reads = 0;
  try {
    for (const who of ["ann", "bob", "owner"]) {
      const ac = new AbortController();
      stops.push(ac);
      const res = await live.openStream(new Request("http://localhost/", { headers: { "x-test-user": who }, signal: ac.signal }), W);
      texts[who] = "";
      void (async () => { for await (const chunk of res.body) texts[who] += new TextDecoder().decode(chunk); })().catch(() => {});
    }
    stmts.clear();
    domain.prepare = (sql) => {
      const st = prepare(sql);
      if (sql !== "SELECT * FROM v2_asks WHERE ws_id = ?") return st;
      return new Proxy(st, { get: (t, k) => (typeof t[k] === "function" ? (...a) => (k === "all" && reads++, t[k](...a)) : t[k]) });
    };
    await actOnAsk(pp("ann"), "ask_ann", "mention", { date: "2026-12-01", text: "Once more", source_title: "Review" });
    // Each stream looks on its own turn, so wait for the two that hear of it, then long enough for the third to have looked.
    for (let i = 0; i < 200 && !["ann", "owner"].every((who) => /event: change/.test(texts[who])); i++) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 400));
  } finally {
    domain.prepare = prepare;
    stmts.clear();
    for (const ac of stops) ac.abort();
  }
  const heard = (who) => [...texts[who].matchAll(/event: change\ndata: (.*)/g)].flatMap((m) => JSON.parse(m[1]).views);
  assert.deepEqual([heard("ann"), heard("owner")], [["asks"], ["asks", "record"]], "the person asked and the owner hear that their asks moved, the owner also that the record did, and nothing else");
  assert.doesNotMatch(texts.bob, /event: change/, "a member who can't read the ask hears nothing");
  assert.equal(reads, 1, "one write reads the workspace's asks once for the three streams");
});

await test("the session list can be cut to the newest, and says how many there are", async () => {
  await small();
  await db.tx(() => {
    for (let i = 0; i < 3; i++) session(pad("ann", i), "ann", iso(Date.now() - (9 - i) * DAY), { goalId: "g_open" });
    session(pad("bob", 0), "bob", iso(Date.now() - DAY));
  });
  const ann = sessions.listSessions(pp("ann"), 2);
  assert.deepEqual([ann.mine.map((s) => s.session_key), ann.mine_total, ann.all, ann.all_total], [[pad("ann", 2), pad("ann", 1)], 3, null, null]);
  const owner = sessions.listSessions(pp("owner"), 2);
  assert.deepEqual([owner.mine_total, owner.all.map((s) => s.session_key), owner.all_total], [0, [pad("bob", 0), pad("ann", 2)], 4]);
  const whole = sessions.listSessions(pp("owner"));
  assert.deepEqual([whole.all.length, whole.all_total], [4, 4]);
  assert.equal(sessions.listSessions(pp("ann")).mine[0].current_epoch.goal.title, "Goal g_open");
});

await test("a token count no request could use is refused, and the largest real ones are not", async () => {
  const at = await small();
  const key = pad("tokens", "");
  const epoch = await db.tx(() => session(key, "ann", at));
  const put = (more, n = 1) => sessions.ingestUsage(pp("ann"), device("ann"), key, { rows: [wireRow(`up${n}`, epoch, iso(Date.now()), more)] });
  for (const more of [{ input: Number.MAX_SAFE_INTEGER }, { cache_read: 1_000_000_001 }, { output: 2 ** 40 }, { est_list_usd_micros: 1_000_000_000_001 }]) await refused(() => put(more), 400, "bad_request");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM v2_usage").n, 0);
  assert.equal((await put({ input: 1_000_000_000, cache_read: 1_000_000_000, est_list_usd_micros: 1_000_000_000_000 }, 2)).accepted, 1);
});

await test("rows stored before that limit break no reader and no retention run", async () => {
  const now = Date.now();
  const at = await small(now);
  const month = iso(now).slice(0, 7);
  const key = pad("huge", "");
  const max = Number.MAX_SAFE_INTEGER;
  await db.tx(() => {
    db.run("INSERT INTO v2_pods (id, ws_id, name, created_at) VALUES ('pod_a', ?, 'Team', ?)", W, at);
    db.run("INSERT INTO v2_team_budgets VALUES (?, 'pod_a', ?, 1000000, NULL, NULL, 'owner', ?)", W, month, at);
    db.run("UPDATE v2_goals SET pod_id = 'pod_a' WHERE id = 'g_open'");
    const epoch = session(key, "ann", at, { goalId: "g_open" });
    for (let n = 0; n < 1100; n++) usage(key, epoch, n, iso(now - n), { input: max, output: max, cache_read: max, est_list_usd_micros: max });
  });
  const input = spend(pp("ann"), "goal", null, null);
  assert.ok(JSON.stringify(input).length > 0);
  spend(pp("ann"), "session", null, null);
  spend(pp("ann"), "team", null, null);
  assert.ok(sessions.listSessions(pp("ann")).mine[0].usage.input >= max);
  allocation(pp("ann"), null, null);
  goalListReview(pp("owner"));
  recordSnapshot(W, "g_open", iso(now));
  await budgetBurn(pp("owner"), "pod_a", month, now);
  buildReport(db, { now: new Date(now) });
  const later = new Date(now + 500 * DAY);
  const counts = await retention.runRetention(db, db.tx, later, { env: {}, secret: "test" });
  assert.equal(counts.sessions_rolled_up, 1);
  assert.equal(db.get("SELECT MAX(input) AS n FROM v2_spend_rollups").n, max, "a roll-up holds at most the largest exact number");
  spend(pp("ann"), "goal", null, null);
});

await test("a usage row dated ahead counts when it came", async () => {
  const at = await small();
  const key = pad("ahead", "");
  const epoch = await db.tx(() => session(key, "ann", at));
  const now = Date.now();
  const rows = [["far", 10], ["near", 4], ["now", 0]].map(([n, minutes]) => wireRow(n, epoch, iso(now + minutes * 60_000)));
  const r = await sessions.ingestUsage(pp("ann"), device("ann"), key, { rows });
  assert.deepEqual(r, { accepted: 3, duplicates: 0, conflicts: 0, refused: [] });
  const stored = Object.fromEntries(db.all("SELECT request_key, ts, received_at FROM v2_usage WHERE session_key = ?", key).map((x) => [x.request_key, x]));
  assert.equal(stored[rows[0].request_key].ts, stored[rows[0].request_key].received_at);
  for (const x of rows.slice(1)) assert.equal(stored[x.request_key].ts, x.ts);
  assert.deepEqual(await sessions.ingestUsage(pp("ann"), device("ann"), key, { rows }), { accepted: 0, duplicates: 3, conflicts: 0, refused: [] });
  const other = [{ ...rows[0], input: rows[0].input + 1 }, { ...rows[2], ts: iso(now - 60_000) }];
  assert.deepEqual(await sessions.ingestUsage(pp("ann"), device("ann"), key, { rows: other }), { accepted: 0, duplicates: 0, conflicts: 2, refused: [] });
});

await test("a member made a viewer adds nothing from then on", async () => {
  const at = await small();
  const key = pad("viewer", "");
  const epoch = await db.tx(() => session(key, "ann", at));
  const row = (n, t) => wireRow(n, epoch, iso(t));
  const send = (...rows) => sessions.ingestUsage(pp("ann"), device("ann"), key, { rows });
  const before = Date.now() - 1000;
  const started = { epoch_id: `ep_${"n".repeat(24)}`, goal_id: null, starts_at: iso(before), cause: "manual" };
  await sessions.openBindingEpoch(pp("ann"), device("ann"), key, started);
  await setMemberRole(pp("owner"), "ann", "viewer");
  const changed = Date.parse(db.get("SELECT at FROM v2_audit WHERE action = 'member.role_changed'").at);
  const late = [row("at", changed), row("after", changed + 1000)];
  assert.deepEqual(await send({ ...row("before", changed - 1), epoch_id: started.epoch_id }, ...late), { accepted: 1, duplicates: 0, conflicts: 2, refused: late.map((r) => r.request_key) });
  await refused(() => sessions.openBindingEpoch(pp("ann"), device("ann"), key, { ...started, epoch_id: `ep_${"m".repeat(24)}`, starts_at: iso(Date.now()) }), 403, "read_only");
  assert.equal((await sessions.openBindingEpoch(pp("ann"), device("ann"), key, started)).epoch_id, started.epoch_id, "a retry of a stored one still succeeds");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM v2_epochs").n, 2);
  db.run("DELETE FROM v2_audit");
  assert.equal((await send(row("unknown", before))).conflicts, 1, "with no record of when, nothing counts");
  await setMemberRole(pp("owner"), "ann", "member");
  assert.equal((await send({ ...row("again", Date.now()), epoch_id: started.epoch_id })).accepted, 1);
});

/** Another connection holds the write lock while `start()` waits for it, makes `change` and commits. */
async function whileWaiting(start, change) {
  const other = new DatabaseSync(path.join(process.env.ALIGN_DATA_DIR, "v2", "align.sqlite"));
  other.exec("BEGIN IMMEDIATE");
  const outcome = start().then((value) => ({ value }), (error) => ({ error }));
  await new Promise((r) => setTimeout(r, 30));
  other.exec(change);
  other.exec("COMMIT");
  other.close();
  return outcome;
}

await test("an alignment is not approved toward a goal dropped while it waited to be written", async () => {
  const at = await small();
  const key = pad("race", "");
  await db.tx(() => {
    session(key, "owner", at);
    goal("g_from", "owner", at);
  });
  const ask = (b) => createAlignment(pp("owner"), { target_goal_id: "g_open", ...b });
  const drop = (id) => `UPDATE v2_goals SET status = 'dropped' WHERE id = '${id}'`;
  const target = await whileWaiting(() => ask({ choice: "work_toward", session_keys: [key] }), drop("g_open"));
  assert.equal(target.error?.code, "goal_not_active");
  db.exec("UPDATE v2_goals SET status = 'active'");
  const source = await whileWaiting(() => ask({ choice: "contribution", source_goal_id: "g_from" }), drop("g_from"));
  assert.equal(source.error?.code, "goal_not_active");
  db.exec("UPDATE v2_goals SET status = 'active'");
  const viewer = await whileWaiting(() => ask({ choice: "work_toward", session_keys: [key] }), "UPDATE v2_members SET role = 'viewer' WHERE user_id = 'owner'");
  assert.equal(viewer.error?.code, "read_only");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM v2_alignments").n, 0);
  assert.equal(db.get("SELECT governing_goal_id AS g FROM v2_sessions WHERE session_key = ?", key).g, null);
});

await test("a stop, usage or a goal's parent review that waited to be written reads the state again", async () => {
  const at = await small();
  const key = pad("waited", "");
  const epoch = await db.tx(() => session(key, "ann", at));
  const end = `UPDATE v2_sessions SET state = 'stopped', stopped_at = '${iso(Date.now())}' WHERE session_key = '${key}'`;
  const share = "UPDATE v2_sessions SET state = 'shared', stopped_at = NULL";
  assert.equal((await whileWaiting(() => sessions.setAgentStop(pp("ann"), key, true), end)).error?.code, "sharing_stopped");
  db.exec(share);
  assert.equal((await whileWaiting(() => sessions.ingestUsage(pp("ann"), device("ann"), key, { rows: [wireRow("w", epoch, iso(Date.now()))] }), end)).error?.code, "sharing_stopped");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM v2_usage").n, 0);
  await db.tx(() => {
    goal("g_child", "owner", at);
  });
  await createAlignment(pp("owner"), { target_goal_id: "g_open", source_goal_id: "g_child", choice: "contribution" });
  assert.equal((await whileWaiting(() => confirmParent(pp("owner"), "g_child", "g_open"), "UPDATE v2_alignments SET state = 'revoked'")).error?.status, 404);
});

await test("a sample workspace stays out of the report after its creation event is deleted", async () => {
  await small();
  const now = Date.now();
  db.run("UPDATE v2_workspaces SET is_sample = 1");
  const key = pad("sample", "");
  await db.tx(() => {
    const epoch = session(key, "ann", iso(now - DAY), { goalId: "g_open" });
    usage(key, epoch, 1, iso(now - 3600_000));
    db.run("INSERT INTO v2_events (name, ws_id, at, props) VALUES ('value_card_viewed', ?, ?, '{}')", W, iso(now));
  });
  const r = buildReport(db, { now: new Date(now) });
  assert.equal(r.weekly_active_workspaces.reduce((n, w) => n + w.active, 0), 0);
  assert.deepEqual(r.value.viewed, { people: 0, workspaces: 0 });
});

await test("months back end on the last day of a shorter month", async () => {
  await small();
  for (const [now, kept, gone] of [
    ["2027-03-31T12:00:00.000Z", "2026-02-28T12:00:00.000Z", "2026-02-28T11:59:59.999Z"],
    ["2029-03-31T12:00:00.000Z", "2028-02-29T12:00:00.000Z", "2028-02-29T11:59:59.999Z"],
    ["2028-07-31T12:00:00.000Z", "2027-06-30T12:00:00.000Z", "2027-06-30T11:59:59.999Z"],
    ["2028-01-15T12:00:00.000Z", "2026-12-15T12:00:00.000Z", "2026-12-15T11:59:59.999Z"],
  ]) {
    db.run("DELETE FROM v2_events");
    for (const t of [kept, gone]) db.run("INSERT INTO v2_events (name, ws_id, at, props) VALUES ('invite_sent', ?, ?, '{}')", W, t);
    await retention.runRetention(db, db.tx, new Date(now), { env: {}, secret: "test" });
    assert.deepEqual(db.all("SELECT at FROM v2_events").map((r) => r.at), [kept], `13 months before ${now}`);
  }
  db.run("DELETE FROM v2_audit");
  for (const t of ["2027-02-28T12:00:00.000Z", "2027-02-28T11:00:00.000Z"]) db.run("INSERT INTO v2_audit (ws_id, action, at) VALUES (?, 'test', ?)", W, t);
  await retention.runRetention(db, db.tx, new Date("2028-02-29T12:00:00.000Z"), { env: {}, secret: "test" });
  assert.deepEqual(db.all("SELECT at FROM v2_audit").map((r) => r.at), ["2027-02-28T12:00:00.000Z"], "12 months before 29 February");
});

await test("a busy workspace's week is read for the goals feed at most every 30 s, a small one's every time, and a hold is always in the next feed", async () => {
  const now = Date.now();
  const at = iso(now - 2 * DAY);
  let epochs;
  await db.tx(() => {
    workspace([["ann", "owner"]], iso(now - 10 * DAY));
    for (const id of ["g_one", "g_two"]) goal(id, "ann", at);
    epochs = Object.fromEntries(["g_one", "g_two"].map((id) => [id, { key: pad("v2s_", id), epoch: session(pad("v2s_", id), "ann", at, { goalId: id }) }]));
  });
  const add = (id, from, n) => db.tx(() => { for (let i = from; i < from + n; i++) usage(epochs[id].key, epochs[id].epoch, `${id}${i}`, iso(now - DAY)); });
  const share = (t) => feedAllocation(pp("ann"), t).get("g_one").share_7d;
  await add("g_one", 0, 100);
  assert.equal(share(now), 100);
  await add("g_two", 0, 100);
  assert.equal(share(now + 1), 50, "200 rows are read again a moment later");
  await add("g_one", 100, 20_000);
  assert.equal(share(now + 2), 100);
  await add("g_two", 100, 20_000);
  assert.equal(share(now + 3), 100, "20,200 rows, read a moment ago, are not");
  db.run("INSERT INTO v2_goal_holds (ws_id, goal_id, reason, held_by, held_at) VALUES (?, 'g_one', 'wait', 'ann', ?)", W, iso(now));
  assert.equal(feedAllocation(pp("ann"), now + 4).get("g_one").held, true, "a hold is there at once");
  assert.equal(share(now + 4_100), 50, "and they are after 200 µs for each row");
  await add("g_one", 30_000, 150_000);
  assert.equal(share(now + 4_200), 50);
  assert.ok(share(now + 4_000) > 85, "a clock that was set back keeps nothing");
  await add("g_two", 30_000, 150_000);
  assert.ok(share(now + 33_900) > 85);
  assert.equal(share(now + 34_000), 50, "after 30 s at the latest");
  Object.assign(globalThis.__alignWeekSums.get(W), { db: {}, sums: [] });
  assert.equal(share(now + 34_001), 50, "what was kept of another database is not used");
  const t0 = process.cpuUsage().user;
  for (let i = 0; i < 50; i++) goalsFeed(pp("ann"));
  const ms = (process.cpuUsage().user - t0) / 1000;
  console.log(`      50 goals feeds over 340,200 rows of the week: ${ms.toFixed(0)} ms of CPU`);
});

await test("a pid file left behind stops a start only while the server that wrote it runs", async () => {
  const file = path.join(process.env.ALIGN_DATA_DIR, ".pid");
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    await new Promise((r) => other.once("spawn", r));
    writeFileSync(file, String(other.pid));
    assert.throws(() => startup(), new RegExp(`Another Align server \\(pid ${other.pid}\\) is using .*Stop it first\\. If process ${other.pid} is not Align, delete .*\\.pid\\.`));
    assert.equal(readFileSync(file, "utf8"), String(other.pid));
    const before = new Date(Date.now() - 60_000);
    utimesSync(file, before, before);
    startup();
    assert.equal(readFileSync(file, "utf8"), String(process.pid), "the number belongs to a process that started after the file was written");
    writeFileSync(file, "999999");
    startup();
    assert.equal(readFileSync(file, "utf8"), String(process.pid), "nobody has the number");
  } finally {
    other.kill("SIGKILL");
    if (existsSync(file)) rmSync(file);
  }
});

console.log(`test-server-load: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
