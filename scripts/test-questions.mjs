#!/usr/bin/env node
// An agent's question to its goal's owner (LIM-2505, lib/v2/questions.ts): the real domain modules, migrations and
// SQLite transactions, without a Next build or listener. The machine's side, over HTTP, is in test-agent-live.mjs.
// Run: node --test scripts/test-questions.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MIGRATIONS } from "../lib/v2/migrations/index.mts";

// The @/ paths and extensionless imports of the app, as test-budgets.mjs resolves them. No question code is replaced.
const fixtures = new Map([
  [new URL("../lib/secret.ts", import.meta.url).href, 'export const secret = () => "question-test-secret"; export const signPayload = () => { throw new Error("unused test dependency"); };'],
  [new URL("../lib/v2/captcha.ts", import.meta.url).href, 'export const requireCaptcha = () => { throw new Error("unused test dependency"); };'],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^next\/[a-z-]+$/.test(specifier)) return nextResolve(`${specifier}.js`, context);
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}`, import.meta.url).href, context);
    if (specifier.startsWith(".") && ["../lib/", "../app/"].some((dir) => context.parentURL?.startsWith(new URL(dir, import.meta.url).href))) {
      const url = new URL(specifier, context.parentURL);
      if (!path.extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (fixtures.has(url)) return { format: "module", source: fixtures.get(url), shortCircuit: true };
    if (url.endsWith(".json")) return { format: "module", source: `export default ${readFileSync(new URL(url), "utf8")};`, shortCircuit: true };
    if (url === new URL("../lib/v2/errors.ts", import.meta.url).href) {
      const source = readFileSync(new URL(url), "utf8").replaceAll("public ", "").replace("super(message ?? code);", "super(message ?? code); Object.assign(this, { status, code, extra });");
      return { format: "module-typescript", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const db = await import("../lib/v2/db.ts");
const Q = await import("../lib/v2/questions.ts");
const { createGoal, goalsFeed, newGoalVersion } = await import("../lib/v2/goals.ts");
const { memberPrincipal, removeMember, setMemberRole, updateWorkspace, workspaceDetail } = await import("../lib/v2/workspaces.ts");
const { deleteSession, mySessions, openBindingEpoch, stopSharing } = await import("../lib/v2/sessions.ts");
const { directivesFor, recordReceipt } = await import("../lib/v2/directives.ts");
const { listRequests, sendRequest } = await import("../lib/v2/requests.ts");
const { runRetention } = await import("../lib/v2/retention-core.mts");
const { purgeWorkspace, SCHEMA_VERSION } = await import("../lib/v2/core.mts");
const { activityFor } = await import("../lib/v2/activity.ts");
const { goalActivity } = await import("../lib/v2/goal-activity.ts");
const retention = await import("../lib/v2/retention.ts");
const { registerWorkspaceTools } = await import("../lib/mcp/tools/workspace.ts");

const RealDate = Date;
const START = RealDate.parse("2031-03-03T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let now = START;
const iso = (ms = now) => new RealDate(ms).toISOString();
const second = (ms) => iso(ms).replace(/\.\d+Z$/, "Z");
const W = "ws_questions1";
const OTHER_WS = "ws_questions2";
const LIMIT_TEXT = "Drop the old ledger cluster before the cutover.";
const KEY = { lena: "L".repeat(43), lena2: "M".repeat(43), milo: "N".repeat(43), dana: "D".repeat(43) };
const PEOPLE = { dana: "Dana Lee", lena: "Lena Park", milo: "Milo Reyes", olga: "Olga Owner", vic: "Vic Viewer", zoe: "Zoe Elsewhere" };
const pp = (who, ws = W) => memberPrincipal(ws, who);
const dev = (who) => ({ kind: "device", deviceId: `dv_${who}`, user: { id: who, name: PEOPLE[who], email: `${who}@example.test` }, grants: new Set([W]) });
const refused = (p, status, code, extra) =>
  assert.rejects(p, (e) => {
    assert.deepEqual([e.status, e.code], [status, code], e.stack);
    if (extra) for (const [k, v] of Object.entries(extra)) assert.deepEqual(e.extra?.[k], v, k);
    return true;
  });
let n = 0;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const newQuestionId = () => `aq_${String(++n).padStart(24, "0").replace(/[0-9]/g, (d) => ALPHABET[Number(d)])}`;

/** A database with Dana's goal "Ship the v2 onboarding flow", a second goal of hers, Lena's and Milo's sessions on the
 *  first, and the workspace switch on (unless `off`). */
async function world(fn, { off = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "align-questions-"));
  const previous = { HOSTED: process.env.HOSTED, ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX };
  process.env.HOSTED = "";
  process.env.ALIGN_DATA_DIR = dir;
  now = START;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  };
  try {
    db.exec("CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY); CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT)");
    db.migrate();
    for (const [id, name] of Object.entries(PEOPLE)) db.run("INSERT INTO ba_user VALUES (?, ?, ?)", id, name, `${id}@example.test`);
    for (const [ws, owner] of [[W, "olga"], [OTHER_WS, "zoe"]]) db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES (?, 'Test workspace', ?, ?)", ws, owner, iso());
    const join = (ws, who, role) => db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, ?, ?, ?)", ws, who, role, iso());
    for (const [who, role] of [["olga", "owner"], ["dana", "member"], ["lena", "member"], ["milo", "member"], ["vic", "viewer"]]) join(W, who, role);
    join(OTHER_WS, "zoe", "owner");
    db.run("INSERT INTO v2_pods (id, ws_id, name, created_at) VALUES ('pod_growth1', ?, 'Growth', ?)", W, iso());
    for (const [who, role] of [["dana", "member"], ["lena", "member"], ["milo", "lead"]]) db.run("INSERT INTO v2_pod_members (ws_id, pod_id, user_id, role, created_at) VALUES (?, 'pod_growth1', ?, ?, ?)", W, who, role, iso());
    const goal = await createGoal(pp("dana"), {
      title: "Ship the v2 onboarding flow",
      level: "team",
      team_id: "pod_growth1",
      visibility: "workspace",
      measures: [{ text: "Everyone is on the new flow" }],
      limits: [{ type: "must_not", text: LIMIT_TEXT, path_anchors: ["infra/ledger/**"] }, { type: "must", text: "Keep the old sign-in page working." }],
    });
    const next = await createGoal(pp("dana"), { title: "Retire the old onboarding flow", level: "team", team_id: "pod_growth1", visibility: "workspace", measures: [{ text: "Nobody uses it" }] });
    const x = { goal, next, limit: goal.limits[0], limit2: goal.limits[1], epochs: {} };
    x.bind = async (name, goalId = goal.id) => {
      const who = name.replace(/\d$/, "");
      x.epochs[name] = `ep_${name.padEnd(8, "0")}${String(++n).padStart(20, "0")}`;
      await openBindingEpoch(pp(who), dev(who), KEY[name], { epoch_id: x.epochs[name], goal_id: goalId, starts_at: iso(), cause: "manual" });
    };
    for (const name of ["lena", "lena2", "milo", "dana"]) {
      const who = name.replace(/\d$/, "");
      db.run("INSERT OR IGNORE INTO v2_devices (id, user_id, name, public_key, created_at) VALUES (?, ?, 'Laptop', 'test key', ?)", `dv_${who}`, who, iso());
      db.run("INSERT OR IGNORE INTO v2_device_grants (ws_id, device_id) VALUES (?, ?)", W, `dv_${who}`);
      db.run(
        "INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'codex', 'repo', 'onboarding', 'private title', ?, 'shared', ?, ?)",
        W, KEY[name], who, `dv_${who}`, iso(), iso(), iso(),
      );
      await x.bind(name);
    }
    if (!off) await updateWorkspace(pp("olga"), { agent_questions: true });
    now += HOUR;
    x.body = (name = "lena", over = {}) => {
      const { stretch, ...rest } = over;
      return {
        id: newQuestionId(),
        epoch_id: x.epochs[name],
        goal_id: goal.id,
        goal_version: 1,
        limit_id: x.limit.id,
        limit_type: x.limit.type,
        evidence: "tool",
        reason: "crossed",
        stretch: { first_at: second(now - 600_000), last_at: second(now - 60_000), turns: 2, findings: 3, files: 1, ...stretch },
        ...rest,
      };
    };
    x.ask = (name = "lena", over = {}) => Q.askQuestion(pp(name.replace(/\d$/, "")), dev(name.replace(/\d$/, "")), KEY[name], over.id && Object.keys(over).length > 5 ? over : x.body(name, over));
    x.asked = async (name = "lena", over = {}) => {
      const r = await x.ask(name, over);
      assert.equal(r.status, 201);
      return r.body.question.id;
    };
    x.answer = (id, b, who = "dana") => Q.answerQuestion(pp(who), id, b);
    x.read = async (id, who = "dana") => (await Q.getQuestion(pp(who), id)).question;
    x.directives = (who = "lena", after = 0) => directivesFor(dev(who), after);
    x.row = (id) => db.get("SELECT * FROM v2_agent_questions WHERE ws_id = ? AND id = ?", W, id);
    x.count = (sql, ...a) => db.get(`SELECT COUNT(*) AS n FROM ${sql}`, ...a).n;
    await fn(x);
    assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  } finally {
    globalThis.Date = RealDate;
    globalThis.__alignV2Db?.domain.close();
    globalThis.__alignV2Db?.auth.close();
    delete globalThis.__alignV2Db;
    delete globalThis.__alignV2Touches;
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
const run = (name, fn, options) => test(name, () => world(fn, options));

run("a question is stored as ids, fixed words, counts and times, and the owner reads the limit from the goal", async (x) => {
  const body = x.body();
  const r = await x.ask("lena", body);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { question: { id: body.id, state: "open", created_at: iso(), expires_at: iso(now + 72 * HOUR) } });
  const row = x.row(body.id);
  // Every stored value is an id, a fixed word, a whole number, a time or null.
  for (const [k, v] of Object.entries(row)) {
    if (v === null || typeof v === "number") continue;
    assert.match(v, /^((ws|ep|dv|g|aq|lim)_[A-Za-z0-9_-]+|[A-Z]{43}|lena|must_not|tool|crossed|open|\d{4}-\d\d-\d\dT[\d:.]+Z)$/, k);
  }
  const q = await x.read(body.id);
  assert.equal(q.limit.text, LIMIT_TEXT);
  assert.equal(q.goal.title, "Ship the v2 onboarding flow");
  assert.deepEqual(q.stretch, { first_at: iso(now - 600_000), last_at: iso(now - 60_000), turns: 2, findings: 3, files: 1 });
  assert.deepEqual(q.asker, { id: "lena", name: "Lena Park" });
  assert.deepEqual(q.session, { harness: "codex", started_at: iso(START), session_key: null });
  assert.ok(!JSON.stringify(q).includes("private title") && !JSON.stringify(q).includes("infra/ledger"));
});

run("a body with any other key, type or value is refused with one fixed sentence that repeats nothing", async (x) => {
  const canary = "CANARY-secret-value";
  const good = x.body();
  const bodies = [
    { ...good, note: canary },
    { ...good, digest: "a".repeat(16) },
    { ...good, stretch: { ...good.stretch, paths: [`src/${canary}.ts`] } },
    { ...good, limit_id: canary },
    { ...good, evidence: canary },
    { ...good, reason: canary },
    { ...good, goal_version: "1" },
    { ...good, id: `aq_${canary}` },
    { ...good, stretch: { ...good.stretch, turns: 100 } },
    { ...good, stretch: { ...good.stretch, turns: 0 } },
    { ...good, stretch: { ...good.stretch, files: null } },
    { ...good, evidence: "wording" }, // it counts no files
    { ...good, stretch: { ...good.stretch, first_at: canary } },
    { ...good, stretch: { ...good.stretch, first_at: good.stretch.last_at, last_at: good.stretch.first_at } },
    { ...good, stretch: { ...good.stretch, first_at: second(START - HOUR) } }, // before the session took the goal
    { ...good, stretch: null },
    Object.fromEntries(Object.entries(good).slice(1)),
    {},
  ];
  const said = new Set();
  for (const b of bodies)
    await assert.rejects(Q.askQuestion(pp("lena"), dev("lena"), KEY.lena, b), (e) => {
      assert.deepEqual([e.status, e.code], [400, "bad_request"], JSON.stringify(b));
      said.add(e.message);
      return true;
    });
  assert.equal(said.size, 1);
  assert.ok(![...said][0].includes(canary));
  assert.equal(x.count("v2_agent_questions"), 0);
});

run("the same question twice is stored once, and the same id with other values is refused", async (x) => {
  const body = x.body();
  const first = await x.ask("lena", body);
  now += 5 * 60_000;
  const again = await x.ask("lena", body);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, first.body);
  await refused(x.ask("lena", { ...body, stretch: { ...body.stretch, turns: 3 } }), 409, "question_conflict");
  await refused(x.ask("milo", { ...body, epoch_id: x.epochs.milo }), 409, "question_conflict");
  assert.equal(x.count("v2_agent_questions"), 1);
});

run("off by default: nothing is taken until a workspace owner turns it on", async (x) => {
  assert.equal(workspaceDetail(pp("olga")).workspace.agent_questions, false);
  assert.equal(goalsFeed(pp("lena"), true).questions, "off");
  await refused(x.ask(), 409, "questions_off");
  await refused(updateWorkspace(pp("dana"), { agent_questions: true }), 403, "owner_only");
  await refused(updateWorkspace(pp("olga"), { agent_questions: "yes" }), 400, "bad_request");
  assert.equal(x.count("v2_agent_questions"), 0);
  const before = goalsFeed(pp("lena"), true).version;
  assert.equal((await updateWorkspace(pp("olga"), { agent_questions: true })).agent_questions, true);
  assert.equal(goalsFeed(pp("lena"), true).questions, "on");
  assert.notEqual(goalsFeed(pp("lena"), true).version, before, "devices hear of the switch");
  await x.asked();
}, { off: true });

run("only a live share of the caller's own device can ask, about the goal it is on", async (x) => {
  const send = (who, key, b) => Q.askQuestion(pp(who), dev(who), key, b);
  await refused(send("milo", KEY.lena, x.body()), 404, "not_found");
  await refused(Q.askQuestion(pp("lena"), { ...dev("lena"), deviceId: "dv_milo" }, KEY.lena, x.body()), 404, "not_found");
  await refused(send("lena", "Z".repeat(43), x.body()), 404, "not_found");
  await refused(Q.askQuestion(pp("zoe", OTHER_WS), dev("zoe"), KEY.lena, x.body()), 404, "not_found");
  await refused(x.ask("lena", { epoch_id: x.epochs.lena2 }), 409, "not_bound");
  await refused(x.ask("lena", { goal_id: x.next.id }), 409, "not_bound");
  await refused(x.ask("lena", { limit_type: "must" }), 400, "unknown_limit");
  await refused(x.ask("lena", { limit_id: "lim_unknown12345" }), 400, "unknown_limit");
  await refused(x.ask("lena", { goal_version: 9 }), 400, "unknown_limit");
  await refused(x.ask("dana"), 409, "own_goal");
  await refused(x.ask("lena", { evidence: "wording", stretch: { turns: 1, files: null } }), 400, "below_bar");
  await refused(x.ask("lena", { reason: "after_answer" }), 400, "bad_request");
  await refused(x.ask("lena", { stretch: { last_at: second(now + 12 * 60_000) } }), 400, "clock_skew", { server_time: iso() });
  await stopSharing(pp("lena"), dev("lena"), KEY.lena);
  await refused(x.ask(), 409, "sharing_stopped");
  assert.equal(x.count("v2_agent_questions"), 0);
  await x.asked("lena2", { evidence: "wording", stretch: { turns: 2, files: null } });
});

run("a limit the owner adds or rewords after the session took the goal asks nothing", async (x) => {
  const limits = [...x.goal.limits, { type: "must_not", text: "Mention the Harbor account in commit messages.", path_anchors: ["notes/**"] }];
  const v2 = await newGoalVersion(pp("dana"), x.goal.id, { limits });
  const added = v2.limits[2];
  await refused(x.ask("lena", { goal_version: 2, limit_id: added.id, limit_type: added.type }), 409, "limit_changed_in_epoch");
  assert.deepEqual(await Q.listQuestions(pp("dana")), { questions: [] });
  const v3 = await newGoalVersion(pp("dana"), x.goal.id, { limits: v2.limits.map((l) => (l.id === x.limit.id ? { ...l, text: "Drop any cluster before the cutover." } : l)) });
  assert.equal(v3.limits[0].id, x.limit.id);
  for (const goal_version of [1, 2, 3]) await refused(x.ask("lena", { goal_version }), 409, "limit_changed_in_epoch");
  await x.bind("lena"); // taking the goal again takes its limits as they are now
  await x.asked("lena", { goal_version: 3, stretch: { first_at: second(now), last_at: second(now) } });
});

run("one question per stretch: one open per session, one a day about a limit, and quiet after Continue or Dismiss", async (x) => {
  const id = await x.asked();
  const about2 = { limit_id: x.limit2.id, limit_type: x.limit2.type };
  await refused(x.ask("lena", about2), 409, "question_open");
  assert.equal(x.row(id).findings, 3, "a waiting question is never updated");
  await x.asked("lena2");
  await x.answer(id, { action: "steer" });
  now += 8 * HOUR;
  await refused(x.ask(), 409, "question_suppressed", { retry_after: 16 * 3600 });
  now += 16 * HOUR + 1000;
  // The request has to have reached the machine before anything can be asked "after the answer".
  await refused(x.ask("lena", { reason: "after_answer" }), 400, "bad_request");
  const steer = x.directives().find((d) => d.kind === "request");
  await recordReceipt(dev("lena"), steer.id, KEY.lena, "received", iso());
  const again = await x.asked("lena", { reason: "after_answer" });
  assert.equal((await x.read(id)).asked_again_at, iso());
  await x.answer(again, { action: "continue" });
  now += 30 * HOUR;
  await assert.rejects(x.ask(), (e) => e.status === 409 && e.code === "question_suppressed" && e.extra === undefined, "no time to try again within this binding");
});

run("one asker can send three questions about a goal in a week, whatever became of them", async (x) => {
  const first = now;
  for (let i = 0; i < 3; i++) {
    const id = await x.asked("lena", { reason: "crossed", limit_id: i === 1 ? x.limit2.id : x.limit.id, limit_type: i === 1 ? "must" : "must_not" });
    await x.answer(id, { action: "defer" });
    await Q.withdrawQuestion(pp("lena"), dev("lena"), KEY.lena, id);
    now += 25 * HOUR;
  }
  await refused(x.ask("lena2"), 429, "question_budget", { retry_after: Math.ceil((first + 7 * DAY - now) / 1000) });
  await x.asked("milo"); // another person's budget is their own
  now = first + 7 * DAY + 1000;
  await x.asked("lena2");
});

run("a flood is held to 6 question requests an hour and 20 a day for one device, and counted without content", async () => {
  let passed = 0;
  for (let i = 0; i < 50; i++) await Q.countQuestionRequest(pp("lena"), dev("lena")).then(() => passed++, (e) => assert.deepEqual([e.status, e.code, e.extra.retry_after], [429, "rate_limited", 3600]));
  assert.equal(passed, 6);
  await Q.countQuestionRequest(pp("milo"), dev("milo"));
  const events = db.all("SELECT * FROM v2_events WHERE name = 'agent_question_rate_limited'");
  assert.equal(events.length, 44);
  assert.deepEqual([events[0].actor, events[0].props, events[0].ws_id], [null, '{"count":1}', W]);
  for (let h = 1; h < 5; h++) {
    now += HOUR + 1000;
    for (let i = 0; i < 6; i++) await Q.countQuestionRequest(pp("lena"), dev("lena")).then(() => passed++, () => undefined);
  }
  assert.equal(passed, 20);
});

run("only the goal's owner and the asker read a question; everyone else gets what an unknown id gets", async (x) => {
  const id = await x.asked();
  const unknown = newQuestionId();
  const seen = async (p) => {
    try {
      return await p;
    } catch (e) {
      return JSON.stringify([e.status, e.code, e.message, e.extra]);
    }
  };
  for (const [who, ws] of [["milo", W], ["vic", W], ["olga", W], ["zoe", OTHER_WS]]) {
    assert.deepEqual(await Q.listQuestions(pp(who, ws)), { questions: [] }, who);
    const missing = await seen(Q.getQuestion(pp(who, ws), unknown));
    assert.match(missing, /^\[404,"not_found"/);
    assert.equal(await seen(Q.getQuestion(pp(who, ws), id)), missing, who);
    assert.equal(await seen(Q.answerQuestion(pp(who, ws), id, { action: "continue" })), missing, who);
  }
  assert.equal(x.row(id).owner_seen_at, null, "nobody who may not read it marks it shown");
  const asker = await x.read(id, "lena");
  assert.deepEqual(asker.can, { answer: false, withdraw: true });
  assert.equal(asker.session.session_key, KEY.lena);
  assert.equal(x.row(id).owner_seen_at, null, "the asker reading it is not the owner being shown it");
  now += 1000;
  const [listed] = (await Q.listQuestions(pp("dana"))).questions;
  assert.deepEqual(listed.can, { answer: true, withdraw: false });
  assert.equal(listed.owner_seen_at, iso());
  now += 1000;
  assert.equal((await x.read(id)).owner_seen_at, iso(now - 1000), "the first time only");
});

run("only the goal's owner answers: not the asker, not a viewer who owns the goal", async (x) => {
  const id = await x.asked();
  await refused(x.answer(id, { action: "continue" }, "lena"), 403, "not_goal_owner");
  await setMemberRole(pp("olga"), "dana", "viewer");
  for (const b of [{ action: "continue" }, { action: "steer" }, { action: "switch_goal", target_goal_id: x.next.id }, { action: "defer" }, { action: "dismiss" }]) await refused(x.answer(id, b), 403, "read_only");
  assert.equal(x.row(id).state, "open");
  assert.equal((await x.read(id)).can.answer, false);
  assert.deepEqual(x.directives().filter((d) => d.kind === "answer" || d.kind === "request"), []);
});

run("Continue reaches only the asking session, as ids and the owner's name, and its receipts say how far it got", async (x) => {
  const id = await x.asked();
  await x.asked("milo");
  now += HOUR;
  const { question } = await x.answer(id, { action: "continue" });
  assert.equal(question.state, "answered");
  assert.deepEqual(question.answer_status.receipts, []);
  const mine = x.directives().filter((d) => d.kind === "answer");
  assert.equal(mine.length, 1);
  const { id: directive, seq, ...d } = mine[0];
  assert.ok(seq > 0);
  assert.deepEqual(d, {
    ws: W,
    kind: "answer",
    session_keys: [KEY.lena],
    goal: null,
    binding: null,
    created_at: iso(),
    answer: { question_id: id, action: "continue", goal: { id: x.goal.id, version: 1 }, limit_id: x.limit.id, by: { id: "dana", name: "Dana Lee" }, at: iso() },
  });
  assert.deepEqual(x.directives("milo").filter((o) => o.kind === "answer"), []);
  for (const state of ["received", "applied"]) await recordReceipt(dev("lena"), directive, KEY.lena, state, iso());
  assert.deepEqual((await x.read(id)).answer_status.receipts.map((r) => r.state), ["received", "applied"]);
  await refused(recordReceipt(dev("lena"), directive, KEY.lena, "accepted", iso()), 400, "bad_request");
  assert.equal(x.directives().every((o) => o.kind === "answer" || !("answer" in o)), true);
});

run("Steer is an ordinary replan to that session: the note is quoted there, and nobody else sees that it answers a question", async (x) => {
  const id = await x.asked();
  const note = "Keep the old cluster until I confirm the backup";
  await refused(x.answer(id, { action: "continue", note }), 400, "bad_request");
  await refused(x.answer(id, { action: "steer", target_goal_id: x.next.id }), 400, "bad_request");
  await refused(x.answer(id, { action: "steer", note: "x".repeat(281) }), 400, "bad_request");
  assert.equal(x.row(id).state, "open");
  const first = await x.answer(id, { action: "steer", note });
  const twice = await x.answer(id, { action: "steer", note });
  assert.ok(first.request_id && twice.request_id === first.request_id);
  await refused(x.answer(id, { action: "steer", note: "Something else" }), 409, "question_closed", { state: "answered", closed_reason: null });
  await refused(x.answer(id, { action: "continue" }), 409, "question_closed");
  const [d, ...more] = x.directives().filter((o) => o.kind === "request" || o.kind === "answer");
  assert.equal(more.length, 0);
  assert.deepEqual([d.kind, d.request.type, d.request.note, d.request.in_answer_to, d.request.sender.id], ["request", "replan", note, id, "dana"]);
  assert.deepEqual(d.session_keys, [KEY.lena]);
  for (const who of ["dana", "milo", "olga", "lena"]) {
    const view = JSON.stringify(listRequests(pp(who), x.goal.id));
    assert.ok(view.includes(first.request_id) && !view.includes(id) && !view.includes("in_answer_to"), who);
  }
  // An ordinary request keeps the shape it had.
  await sendRequest(pp("dana"), x.goal.id, { type: "checkpoint" });
  assert.equal(x.directives().filter((o) => o.kind === "request").some((o) => o.request.type === "checkpoint" && "in_answer_to" in o.request), false);
});

run("Switch goal waits for the developer: the answer changes no binding and no goal", async (x) => {
  const id = await x.asked();
  await refused(x.answer(id, { action: "switch_goal" }), 400, "bad_request");
  await refused(x.answer(id, { action: "switch_goal", target_goal_id: "g_nosuchgoal1" }), 404, "not_found");
  const goals = () => JSON.stringify(db.all("SELECT * FROM v2_goals ORDER BY id"));
  const bindings = () => JSON.stringify([db.all("SELECT * FROM v2_epochs ORDER BY session_key, starts_at"), db.all("SELECT session_key, state, governing_goal_id FROM v2_sessions ORDER BY session_key")]);
  const before = [goals(), bindings()];
  await x.answer(id, { action: "switch_goal", target_goal_id: x.next.id });
  assert.deepEqual([goals(), bindings()], before);
  const d = x.directives().find((o) => o.kind === "request");
  assert.deepEqual([d.request.type, d.request.target_goal.id, d.request.in_answer_to], ["switch_goal", x.next.id, id]);
  await refused(recordReceipt(dev("lena"), d.id, KEY.lena, "accepted", iso(), true), 400, "bad_request");
  await recordReceipt(dev("lena"), d.id, KEY.lena, "accepted", iso());
  assert.deepEqual([goals(), bindings()], before, "accepting moves nothing here either: the machine opens the new binding");
});

run("an answer the request path refuses leaves the question open", async (x) => {
  const lena = await x.asked();
  const milo = await x.asked("milo");
  await x.answer(lena, { action: "steer" });
  await refused(x.answer(milo, { action: "steer" }), 409, "already_open");
  assert.deepEqual([x.row(milo).state, x.row(milo).answer_action], ["open", null]);
  const d = x.directives().find((o) => o.kind === "request");
  await recordReceipt(dev("lena"), d.id, KEY.lena, "accepted", iso());
  await x.answer(milo, { action: "steer" });
  assert.equal(x.row(milo).state, "answered");
});

run("Defer waits longer and is taken once; the later answer has its own directive", async (x) => {
  const id = await x.asked();
  const created = now;
  now += HOUR;
  const { question } = await x.answer(id, { action: "defer" });
  assert.deepEqual([question.state, question.closed_reason, question.expires_at], ["deferred", null, iso(created + 7 * DAY)]);
  await refused(x.answer(id, { action: "defer" }), 409, "already_deferred");
  now += 6 * DAY;
  await x.answer(id, { action: "continue" });
  assert.deepEqual(x.directives().filter((d) => d.kind === "answer").map((d) => d.answer.action), ["defer", "continue"]);
  assert.equal(x.row(id).state, "answered");
});

run("an unanswered question expires after 72 hours, and no answer is taken then", async (x) => {
  const id = await x.asked();
  now += 72 * HOUR;
  const q = await x.read(id, "lena");
  assert.deepEqual([q.state, q.closed_reason, q.owner_seen_at], ["expired", "timed_out", null]);
  await refused(x.answer(id, { action: "continue" }), 409, "question_closed", { state: "expired", closed_reason: "timed_out" });
  assert.deepEqual(x.directives().filter((d) => d.kind === "answer"), []);
  await x.asked("lena", { limit_id: x.limit2.id, limit_type: "must" }); // it no longer holds the session's one place
});

const CLOSERS = {
  "the session takes another goal": ["epoch_ended", (x) => x.bind("lena", x.next.id)],
  "the session takes the same goal again": ["epoch_ended", (x) => x.bind("lena")],
  "its person stops sharing": ["epoch_ended", () => stopSharing(pp("lena"), dev("lena"), KEY.lena)],
  "its person is removed": ["epoch_ended", () => removeMember(pp("olga"), "lena")],
  "the goal is achieved": ["goal_closed", (x) => newGoalVersion(pp("dana"), x.goal.id, { status: "achieved" })],
  "the limit is removed": ["limit_removed", (x) => newGoalVersion(pp("dana"), x.goal.id, { limits: [x.limit2] })],
  "the goal's owner leaves": ["owner_left", () => removeMember(pp("dana"), "dana")],
};
for (const [what, [reason, change]] of Object.entries(CLOSERS))
  run(`a question closes when ${what}`, async (x) => {
    const id = await x.asked();
    await x.answer(id, { action: "defer" });
    const directives = x.count("v2_directives WHERE kind = 'answer'");
    now += HOUR;
    await change(x);
    const row = x.row(id);
    assert.deepEqual([row.state, row.closed_reason, row.closed_at], ["superseded", reason, iso()]);
    assert.ok(x.count("v2_directives WHERE kind = 'answer'") <= directives, "closing writes no answer");
    if (reason === "owner_left") await refused(x.answer(id, { action: "continue" }), 404, "not_found");
    else await refused(x.answer(id, { action: "continue" }), 409, "question_closed", { state: "superseded", closed_reason: reason });
  });

run("a new goal version that keeps the limit keeps the question, and the answer names the version it was given at", async (x) => {
  const id = await x.asked();
  await newGoalVersion(pp("dana"), x.goal.id, { title: "Ship the v2 onboarding flow to everyone" });
  await x.answer(id, { action: "steer" });
  assert.equal(x.row(id).answered_at_version, 2);
  assert.equal(x.directives().find((d) => d.kind === "request").request.goal.version, 2);
});

run("the asker takes a question back from the sharing device only", async (x) => {
  const id = await x.asked();
  await x.answer(id, { action: "defer" });
  await refused(Q.withdrawQuestion(pp("milo"), dev("milo"), KEY.milo, id), 404, "not_found");
  await refused(Q.withdrawQuestion(pp("lena"), dev("lena"), KEY.lena2, id), 404, "not_found");
  for (let i = 0; i < 2; i++) assert.equal((await Q.withdrawQuestion(pp("lena"), dev("lena"), KEY.lena, id)).question.state, "withdrawn");
  await refused(x.answer(id, { action: "continue" }), 409, "question_closed", { state: "withdrawn", closed_reason: "asker_withdrew" });
});

run("no audit row names a question, at any step", async (x) => {
  const ids = [await x.asked(), await x.asked("milo"), await x.asked("lena2")];
  await x.answer(ids[0], { action: "defer" });
  await x.answer(ids[0], { action: "continue" });
  await x.answer(ids[1], { action: "steer", note: "Please re-plan" });
  await Q.withdrawQuestion(pp("lena"), dev("lena"), KEY.lena2, ids[2]);
  now += 40 * DAY;
  await runRetention(db.sql, db.tx, new Date(), { env: {}, secret: "question-test-secret" });
  const audit = db.all("SELECT action, object_id FROM v2_audit");
  assert.equal(audit.some((a) => ids.includes(a.object_id) || /question\./.test(a.action)), false);
  assert.equal(audit.filter((a) => a.action === "request.sent").length, 1, "the replan is audited as any request is");
  assert.equal(audit.filter((a) => a.action === "workspace.agent_questions_on").length, 1);
});

run("deletion covers it: the session's history, a removed member's sessions, the workspace", async (x) => {
  const everywhere = (id) =>
    db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").filter(({ name }) => JSON.stringify(db.all(`SELECT * FROM "${name}"`)).includes(id)).map((t) => t.name);
  const lena = await x.asked();
  const milo = await x.asked("milo");
  await x.answer(lena, { action: "continue" });
  await x.answer(milo, { action: "steer" });
  await recordReceipt(dev("lena"), x.directives().find((d) => d.kind === "answer").id, KEY.lena, "received", iso());
  assert.deepEqual(everywhere(lena), ["v2_directives", "v2_agent_questions"]);
  await deleteSession(pp("lena"), dev("lena"), KEY.lena);
  assert.deepEqual(everywhere(lena), []);
  assert.deepEqual((await Q.listQuestions(pp("dana"))).questions.map((q) => q.id), [milo]);
  await removeMember(pp("olga"), "milo", { deleteSessions: true });
  assert.deepEqual(everywhere(milo), []);
  const last = await x.asked("lena2");
  await x.answer(last, { action: "dismiss" });
  db.run("UPDATE v2_workspaces SET deleted_at = ? WHERE id = ?", iso(), W);
  await db.tx(() => purgeWorkspace(db.sql, W));
  assert.deepEqual(everywhere(last), []);
});

run("retention deletes a question 30 days after it closed, answered or not, and leaves its request without the link", async (x) => {
  const answered = await x.asked();
  const steered = await x.asked("milo");
  const open = await x.asked("lena2");
  await x.answer(answered, { action: "continue" });
  await x.answer(steered, { action: "steer" });
  const closedAt = now;
  const job = () => runRetention(db.sql, db.tx, new Date(), { env: {}, secret: "question-test-secret" });
  now = closedAt + 30 * DAY - 1000;
  assert.equal((await job()).agent_questions_deleted, 0);
  assert.deepEqual([x.row(open).state, x.row(open).closed_at], ["expired", iso(closedAt + 72 * HOUR)], "its close is when its time was up, not when the job saw it");
  now = closedAt + 30 * DAY;
  assert.equal((await job()).agent_questions_deleted, 2);
  assert.equal(x.count("v2_directives WHERE kind = 'answer'"), 0);
  const request = JSON.parse(db.get("SELECT request_json FROM v2_directives WHERE kind = 'request'").request_json);
  assert.deepEqual(Object.keys(request).sort(), ["cancelled", "request_id"]);
  assert.equal(x.count("v2_requests"), 1);
  now = closedAt + 33 * DAY;
  assert.equal((await job()).agent_questions_deleted, 1);
  assert.equal((await job()).agent_questions_deleted, 0);
  assert.equal(x.count("v2_agent_questions"), 0);
});

run("a person who left becomes a former member in the questions they asked and answered", async (x) => {
  const ids = [await x.asked(), await x.asked("milo")];
  await x.answer(ids[0], { action: "continue" });
  await x.answer(ids[1], { action: "defer" });
  await removeMember(pp("olga"), "dana");
  await removeMember(pp("olga"), "lena");
  // A question outlives its people by at most 30 days, so the job is run on the day they are renamed.
  db.run("UPDATE v2_former_members SET removed_at = ?", iso(now - 30 * DAY));
  await runRetention(db.sql, db.tx, new Date(), { env: {}, secret: "question-test-secret" });
  const rows = JSON.stringify([db.all("SELECT * FROM v2_agent_questions"), db.all("SELECT * FROM v2_directives WHERE kind = 'answer'")]);
  assert.ok(!/"(dana|lena)"|dv_lena|\\"dana\\"/.test(rows), rows);
  assert.match(x.row(ids[0]).asker_id, /^fm_\d$/);
  assert.match(x.row(ids[1]).answered_by, /^fm_\d$/);
  assert.match(x.directives("milo").find((d) => d.kind === "answer").answer.by.name, /^Former member #\d$/);
});

test("a server that stops before migration 43 takes no question and serves everything else", async () => {
  process.env.ALIGN_SCHEMA_MAX = "40";
  try {
    await world(async (x) => {
      assert.equal(db.get("PRAGMA user_version").user_version, 40);
      await refused(x.ask(), 409, "questions_off");
      await refused(updateWorkspace(pp("olga"), { agent_questions: true }), 503, "questions_schema_unavailable");
      assert.equal(workspaceDetail(pp("olga")).workspace.agent_questions, false);
      assert.equal(goalsFeed(pp("lena"), true).questions, "off");
      assert.deepEqual(await Q.listQuestions(pp("dana")), { questions: [] });
      await refused(Q.getQuestion(pp("dana"), newQuestionId()), 404, "not_found");
      await sendRequest(pp("dana"), x.goal.id, { type: "checkpoint" });
      assert.ok(x.directives().some((d) => d.kind === "request"));
      await newGoalVersion(pp("dana"), x.goal.id, { status: "dropped" });
      await stopSharing(pp("lena"), dev("lena"), KEY.lena);
      assert.equal("agent_questions_deleted" in (await runRetention(db.sql, db.tx, new Date(), { env: {}, secret: "question-test-secret" })), true);
    }, { off: true });
  } finally {
    delete process.env.ALIGN_SCHEMA_MAX;
  }
});

run("a connected app's list of directives stays readable after an answer, which it leaves out", async (x) => {
  let tool;
  registerWorkspaceTools({ registerTool: (name, options, handler) => { if (name === "align_get_directives") tool = { options, handler }; } });
  const call = async () => {
    const r = await tool.handler({}, { http: { authInfo: { scopes: ["goals:read"], extra: { uid: "lena", workspaces: [W], kind: "device" } } } });
    return tool.options.outputSchema.parse(r.structuredContent).directives.map((d) => d.kind);
  };
  await sendRequest(pp("dana"), x.goal.id, { type: "checkpoint" });
  const before = await call();
  assert.ok(before.includes("request"));
  await x.answer(await x.asked(), { action: "continue" });
  assert.ok(x.directives().some((d) => d.kind === "answer"), "the machine that asked gets the answer");
  assert.deepEqual(await call(), before);
});

// Rows from before the release switch: this server lists nothing in ALIGN_TRANSFER_CAPABILITIES, as a hosted one never does.
for (const schema of [40, SCHEMA_VERSION]) {
  test(`with nothing released, schema ${schema} serves no stored file name, label or session title, and the start-up job clears them`, async () => {
    process.env.ALIGN_SCHEMA_MAX = String(schema);
    try {
      await world(async (x) => {
        assert.equal(db.get("PRAGMA user_version").user_version, schema);
        db.run("UPDATE v2_sessions SET title = 'CANARY title', repo_alias = NULL");
        const add = (kind, hash, file, text) => db.run("INSERT INTO v2_activity (ws_id, session_key, user_id, goal_id, repo_id, kind, path_hash, path, text, at, expires_at) VALUES (?, ?, 'lena', ?, ?, ?, ?, ?, ?, ?, ?)", W, KEY.lena, x.goal.id, "a".repeat(16), kind, hash, file, text, iso(), iso(now + HOUR));
        add("edit", "b".repeat(16), "src/CANARY.ts", null);
        add("edit", "b".repeat(16), null, null);
        add("task", null, null, "CANARY label");
        const views = () => [activityFor(pp("lena"), 0), goalActivity(pp("lena"), x.goal.id), mySessions(pp("lena")), listRequests(pp("dana"), x.goal.id)];
        assert.equal(views()[0].items.length, 3);
        assert.doesNotMatch(JSON.stringify(views()), /CANARY/);
        const { files, files_hidden, file_count } = views()[1].detail;
        assert.deepEqual([files, files_hidden, file_count], [[], 1, 1]);
        const stored = () => JSON.stringify([db.all("SELECT path, text FROM v2_activity"), db.all("SELECT title FROM v2_sessions")]);
        assert.match(stored(), /CANARY\.ts.*CANARY label.*CANARY title/);
        const { log } = console;
        console.log = () => {};
        try {
          await retention.startRetention(false);
        } finally {
          console.log = log;
          clearInterval(globalThis.__alignRetention);
          delete globalThis.__alignRetention;
          clearTimeout(globalThis.alignOptionalExpiry);
        }
        assert.doesNotMatch(stored(), /CANARY/);
        assert.equal(x.count("v2_activity"), 3, "the signals stay as hashes");
      }, { off: schema < 43 });
    } finally {
      delete process.env.ALIGN_SCHEMA_MAX;
    }
  });
}

run("migration 43 keeps every directive, its number, its deliveries and the counter devices follow", async (x) => {
  assert.ok(SCHEMA_VERSION >= 43);
  // The same rows through a database at 40, with the newest directive deleted: the counter must not go back to it.
  const old = new DatabaseSync(":memory:");
  try {
    old.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY); CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT)");
    for (const sql of MIGRATIONS.slice(0, 40)) old.exec(sql);
    old.exec(`INSERT INTO ba_user VALUES ('u', 'U', 'u@example.test');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws', 'W', 'u', '2031');
      INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES ('dv', 'u', 'D', 'k', '2031');
      INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, started_at, state, created_at, updated_at) VALUES ('ws', 'k', 'u', 'dv', 'codex', 'r', '2031', 'shared', '2031', '2031');
      INSERT INTO v2_directives (seq, id, ws_id, kind, request_json, hold_json, created_at) VALUES (7, 'dir_a', 'ws', 'request', '{"request_id":"rq_1","cancelled":false}', NULL, '2031'), (9, 'dir_b', 'ws', 'hold', NULL, '{"by":"u"}', '2031'), (12, 'dir_c', 'ws', 'stop', NULL, NULL, '2031');
      DELETE FROM v2_directives WHERE id = 'dir_c';
      INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES ('ws', 'dir_a', 'k'), ('ws', 'dir_b', 'k');
      INSERT INTO v2_receipts (ws_id, directive_id, session_key, state, at, recorded_at) VALUES ('ws', 'dir_a', 'k', 'received', '2031', '2031');`);
    const rows = (t) => old.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }));
    const before = { directives: rows("v2_directives"), targets: rows("v2_directive_targets"), receipts: rows("v2_receipts") };
    for (const sql of MIGRATIONS.slice(40, 43)) old.exec(sql);
    assert.deepEqual({ directives: rows("v2_directives"), targets: rows("v2_directive_targets"), receipts: rows("v2_receipts") }, { ...before, directives: before.directives.map((d) => ({ ...d, answer_json: null })) });
    assert.deepEqual(old.prepare("PRAGMA foreign_key_check").all(), []);
    old.exec("PRAGMA foreign_keys = ON; INSERT INTO v2_directives (id, ws_id, kind, created_at) VALUES ('dir_d', 'ws', 'answer', '2031')");
    assert.equal(old.prepare("SELECT seq FROM v2_directives WHERE id = 'dir_d'").get().seq, 13);
    assert.equal(old.prepare("SELECT agent_questions AS q FROM v2_workspaces").get().q, 0);
    old.exec("DELETE FROM v2_directives WHERE id = 'dir_a'");
    assert.equal(rows("v2_receipts").length, 0, "deliveries still go with their directive");
  } finally {
    old.close();
  }
  await sendRequest(pp("dana"), x.goal.id, { type: "checkpoint" });
  assert.throws(() => db.run("INSERT INTO v2_directives (id, ws_id, kind, created_at) VALUES ('dir_x', ?, 'question', ?)", W, iso()), /CHECK/);
  assert.throws(() => db.run("UPDATE v2_directives SET answer_json = '{}' WHERE kind = 'request'"), /CHECK/);
});
