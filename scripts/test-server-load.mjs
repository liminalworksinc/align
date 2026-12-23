#!/usr/bin/env node
// Server data checks that need volume or exact times: the real domain modules, migrations and SQLite transactions on
// synthetic data, without a Next build or a listener (loaded as scripts/test-budgets.mjs loads them).
//   node scripts/test-server-load.mjs
// ALIGN_LOAD_SESSIONS sets how many shared sessions the live stream check uses (default 5000). The longest block it
// may see is ALIGN_LOAD_MAX_BLOCK_MS (default 1500, so that a slow shared CI runner passes); it prints what it measured.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const sessions = await import("../lib/v2/sessions.ts");
const { createAlignment } = await import("../lib/v2/alignments.ts");
const { confirmParent } = await import("../lib/v2/goals.ts");
const { memberPrincipal, setMemberRole } = await import("../lib/v2/workspaces.ts");
const { actOnAsk } = await import("../lib/v2/asks.ts");
const { spend } = await import("../lib/v2/spend.ts");
const { budgetBurn } = await import("../lib/v2/budgets.ts");
const { allocation } = await import("../lib/v2/allocation.ts");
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
    for (let t = 0; t < 5; t++) db.run("INSERT INTO v2_pods VALUES (?, ?, ?, ?)", `pod${t}`, W, `Team ${t}`, at);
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
/** No statement may look for the newest usage of each session (or goal) by walking the workspace's usage by time: a
 *  search of v2_usage_ws_ts with no bound on ts. */
function noUsageWalk(what, fn) {
  const seen = statements(fn);
  assert.ok(seen.length, `${what} reads`);
  for (const sql of seen) {
    const places = [...sql.matchAll(/\?(\d*)/g)];
    const n = places.some((m) => m[1]) ? Math.max(...places.map((m) => Number(m[1]))) : places.length;
    for (const row of db.all(PLAN + sql, ...Array(n).fill(null))) {
      assert.doesNotMatch(row.detail, /v2_usage_ws_ts \(ws_id=\?\)/, `${what} walks the workspace's usage:\n${sql}`);
    }
  }
}

await test("the newest usage of a session or goal is never found by walking the workspace's usage", async () => {
  await seedMany(40, 2);
  noUsageWalk("presence", () => live.presenceFor(pp("u5")));
  noUsageWalk("every goal's activity", () => goalsActivity(pp("u5")));
  noUsageWalk("one goal's activity", () => goalActivity(pp("u5"), "g5"));
  noUsageWalk("a change request's snapshot", () => recordSnapshot(W, "g5", iso(Date.now())));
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

await test("presence and goal activity count what Align heard, from each kind of news", async () => {
  const now = Date.now();
  await small(now);
  const old = iso(now - 20 * DAY);
  const recent = iso(now - 60_000);
  const keys = Object.fromEntries(["silent", "usage", "work", "receipt", "future"].map((n) => [n, pad(n, "")]));
  await db.tx(() => {
    const epochs = Object.fromEntries(Object.entries(keys).map(([n, k]) => (goal(`g_${n}`, "owner", old), [n, session(k, "bob", old, { goalId: `g_${n}` })])));
    usage(keys.silent, epochs.silent, 1, old);
    usage(keys.usage, epochs.usage, 2, recent);
    usage(keys.future, epochs.future, 3, iso(now + 40 * DAY)); // stored before uploads refused it
    db.run("INSERT INTO v2_activity (ws_id, session_key, user_id, goal_id, repo_id, kind, path_hash, at, expires_at) VALUES (?, ?, 'bob', 'g_work', 'repo', 'edit', 'h', ?, ?)", W, keys.work, recent, iso(now + DAY));
    db.run("INSERT INTO v2_directives (id, ws_id, kind, created_at) VALUES ('dir_a', ?, 'stop', ?)", W, old);
    db.run("INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES (?, 'dir_a', ?)", W, keys.receipt);
    db.run("INSERT INTO v2_receipts (ws_id, directive_id, session_key, state, at, recorded_at) VALUES (?, 'dir_a', ?, 'received', ?, ?)", W, keys.receipt, recent, recent);
  });
  const heard = (who) => live.presenceFor(pp(who)).map((g) => [g.goal_id, g.working, g.mine.length]).sort();
  assert.deepEqual(heard("bob"), [["g_receipt", 1, 1], ["g_usage", 1, 1], ["g_work", 1, 1]], "not the silent one, nor one kept alive by usage dated next month");
  assert.deepEqual(heard("ann"), [["g_receipt", 1, 0], ["g_usage", 1, 0], ["g_work", 1, 0]]);
  const { goals } = goalsActivity(pp("ann"));
  assert.equal(goals.length, 7);
  const { sessions: on, active_now, last_activity_at } = goalActivity(pp("ann"), "g_usage");
  assert.deepEqual([on, active_now, last_activity_at], [1, 1, recent]);
  assert.equal(goalActivity(pp("ann"), "g_silent").active_now, 0);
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
    for (const team of ["pod_ann", "pod_bob"]) db.run("INSERT INTO v2_pods VALUES (?, ?, ?, ?)", team, W, team, at);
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
  assert.deepEqual([heard("ann"), heard("owner")], [["asks"], ["asks"]], "the person asked and the owner hear that their asks moved, and nothing else");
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
    db.run("INSERT INTO v2_pods VALUES ('pod_a', ?, 'Team', ?)", W, at);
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

console.log(`test-server-load: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
