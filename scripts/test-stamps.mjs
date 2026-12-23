#!/usr/bin/env node
// Stamps (LIM-2510): the real domain modules, migrations and SQLite, with no Next build or listener.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const LIB = new URL("../lib/", import.meta.url).href;
// Only the server secret and the unused captcha are stand-ins; Node can't strip V2Error's parameter properties.
const fixtures = new Map([
  [`${LIB}secret.ts`, 'export const secret = () => "stamp-test-secret"; export const signPayload = (p) => `signed:${p}`;'],
  [`${LIB}v2/captcha.ts`, 'export const requireCaptcha = () => { throw new Error("unused"); };'],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}`, import.meta.url).href, context);
    if (specifier.startsWith(".") && context.parentURL?.startsWith(LIB)) {
      const url = new URL(specifier, context.parentURL);
      if (!path.extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (fixtures.has(url)) return { format: "module", source: fixtures.get(url), shortCircuit: true };
    if (url.endsWith(".json")) return { format: "module", source: `export default ${readFileSync(new URL(url), "utf8")};`, shortCircuit: true };
    if (url === `${LIB}v2/errors.ts`) {
      const source = readFileSync(new URL(url), "utf8").replaceAll("public ", "").replace("super(message ?? code);", "super(message ?? code); Object.assign(this, { status, code, extra });");
      return { format: "module-typescript", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const saved = { HOSTED: process.env.HOSTED, ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX };
const dir = mkdtempSync(path.join(tmpdir(), "align-stamps-"));
process.env.HOSTED = "";
process.env.ALIGN_DATA_DIR = dir;
delete process.env.ALIGN_SCHEMA_MAX;
const db = await import("../lib/v2/db.ts");
const { memberPrincipal } = await import("../lib/v2/workspaces.ts");
const { ingestStamps, lookupStamps } = await import("../lib/v2/stamps.ts");
const { deleteSession } = await import("../lib/v2/sessions.ts");
const { pseudonymise, runRetention } = await import("../lib/v2/retention-core.mts");
const { purgeWorkspace } = await import("../lib/v2/core.mts");
const { deleteAccount } = await import("../lib/v2/account.ts");
const { deleteMemberSessions } = await import("../lib/v2/lifecycle.ts");

const T0 = "2025-01-10T00:00:00.000Z";
const AT = "2025-01-10T01:00:00.000Z";
const sha = (c) => c.repeat(40);
const KEY = { dev: "d".repeat(43), ann2: "e".repeat(43), secret: "f".repeat(43), other: "g".repeat(43) };
const device = (user, deviceId, ...ws) => ({ kind: "device", user: { id: user }, deviceId, deviceName: deviceId, grants: new Set(ws) });
const DEV = device("dev", "d_dev", "ws_a", "ws_b");
const pp = (who, ws = "ws_a") => memberPrincipal(ws, who);
const stamp = (c, over = {}) => ({ commit: sha(c), patch_id: null, epoch_id: "ep_dev", goal_id: "g_shipgoal", goal_version: 3, model: "claude-opus-5-5", at: AT, ...over });
const send = (stamps, key = KEY.dev, dev = DEV, ws = "ws_a") => ingestStamps(pp(dev.user.id, ws), dev, key, { stamps });
const find = (who, q, ws = "ws_a") => lookupStamps(pp(who, ws), new URLSearchParams(q)).stamps;
const missing = (who, q, ws) => assert.throws(() => find(who, q, ws), (e) => e.status === 404 && e.code === "not_found");
const count = (where = "1=1") => db.get(`SELECT COUNT(*) AS n FROM v2_stamps WHERE ${where}`).n;

before(() => {
  db.exec("CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY, userId TEXT); CREATE TABLE ba_verification (id TEXT PRIMARY KEY, identifier TEXT, expiresAt TEXT); CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT)");
  db.migrate();
  for (const who of ["owner", "dev", "viewer", "readonly", "outside"]) {
    db.run("INSERT INTO ba_user VALUES (?, ?, ?)", who, who, `${who}@example.test`);
    db.run("INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES (?, ?, ?, ?, ?)", `d_${who}`, who, who, `k_${who}`, T0);
  }
  db.run("INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES ('d_dev2', 'dev', 'second', 'k_dev2', ?)", T0);
  for (const ws of ["ws_a", "ws_b"]) {
    db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES (?, ?, 'owner', ?)", ws, ws, T0);
    for (const [who, role] of [["owner", "owner"], ["dev", "member"], ["viewer", "member"], ["readonly", "viewer"]]) db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, ?, ?, ?)", ws, who, role, T0);
    for (const d of ["d_dev", "d_dev2"]) db.run("INSERT INTO v2_device_grants (device_id, ws_id) VALUES (?, ?)", d, ws);
  }
  goal("ws_a", "g_shipgoal", "workspace", "CANARY-TITLE Ship v2", 5);
  goal("ws_a", "g_secretgoal", "private", "Private goal", 3);
  goal("ws_b", "g_othergoal", "workspace", "Other", 3);
  session("ws_a", KEY.dev, "ep_dev", "g_shipgoal");
  session("ws_a", KEY.ann2, "ep_ann2", "g_shipgoal");
  session("ws_a", KEY.secret, "ep_secret", "g_secretgoal");
  session("ws_b", KEY.other, "ep_other", "g_othergoal");
  // The session acknowledged version 4 of the goal.
  db.run("INSERT INTO v2_directives (id, ws_id, kind, goal_id, goal_json, created_at) VALUES ('dir_v4', 'ws_a', 'goal_version', 'g_shipgoal', ?, ?)", JSON.stringify({ id: "g_shipgoal", version: 4 }), T0);
  db.run("INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES ('ws_a', 'dir_v4', ?)", KEY.dev);
  db.run("INSERT INTO v2_receipts (ws_id, directive_id, session_key, state, at, recorded_at) VALUES ('ws_a', 'dir_v4', ?, 'received', ?, ?)", KEY.dev, T0, T0);
});

function goal(ws, id, visibility, title, versions) {
  db.run(
    "INSERT INTO v2_goals (id, ws_id, version, title, measures_json, anchors_json, status, owner_id, visibility, level, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', '[]', 'active', 'dev', ?, 'team', ?, ?)",
    id, ws, versions, title, visibility, T0, T0,
  );
  for (let v = 1; v <= versions; v++) db.run("INSERT INTO v2_goal_versions (ws_id, goal_id, version, title, measures_json, anchors_json, status, content_hash, created_by, created_at) VALUES (?, ?, ?, ?, '[]', '[]', 'active', ?, 'dev', ?)", ws, id, v, title, `h${v}`, `2025-01-0${v}T00:00:00.000Z`);
}
function session(ws, key, epoch, goalId) {
  db.run("INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, started_at, state, created_at, updated_at) VALUES (?, ?, 'dev', 'd_dev', 'codex', 'r', ?, 'shared', ?, ?)", ws, key, T0, T0, T0);
  db.run("INSERT INTO v2_epochs (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, cause, authority, created_at) VALUES (?, ?, ?, ?, 3, ?, 'manual', 'own', ?)", ws, key, epoch, goalId, T0, T0);
}

after(() => {
  const opened = globalThis.__alignV2Db;
  if (opened) { opened.domain.close(); opened.auth.close(); delete globalThis.__alignV2Db; }
  if (globalThis.alignOptionalExpiry) clearTimeout(globalThis.alignOptionalExpiry);
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
});

test("a stamp is stored once, and a lookup names the goal, the version and when it became current", async () => {
  assert.deepEqual(await send([stamp("1")]), { accepted: 1, duplicates: 0, refused: [] });
  assert.deepEqual(await send([stamp("1", { goal_version: 4, model: "another" })]), { accepted: 0, duplicates: 1, refused: [] });
  assert.deepEqual(find("owner", { commit: sha("1") }), [
    { goal: { id: "g_shipgoal", title: "CANARY-TITLE Ship v2" }, goal_version: 3, version_current_at: "2025-01-03T00:00:00.000Z", model: "claude-opus-5-5", harness: "codex", evidence_class: "agent_reported" },
  ]);
});

test("a version the session can't have had is stored as unknown: period at 3, receipt for 4", async () => {
  await send([stamp("2", { goal_version: 2 }), stamp("3", { goal_version: 4 }), stamp("4", { goal_version: 5 }), stamp("5", { goal_version: null })]);
  assert.deepEqual(["2", "3", "4", "5"].map((c) => find("owner", { commit: sha(c) })[0].goal_version), [null, 4, null, null]);
  // Another session with no receipt can't claim version 4.
  await send([stamp("3", { epoch_id: "ep_ann2", goal_version: 4 })], KEY.ann2);
  assert.deepEqual(find("owner", { commit: sha("3") }).map((s) => s.goal_version).sort(), [4, null], "and it hides nothing of the first");
});

test("only the sharing device, a period of that session and that period's goal are taken", async () => {
  const before = count();
  await assert.rejects(send([stamp("6")], KEY.dev, device("dev", "d_dev2", "ws_a")), (e) => e.status === 404);
  await assert.rejects(send([stamp("6")], KEY.dev, device("owner", "d_owner", "ws_a")), (e) => e.status === 404 || e.status === 403);
  const r = await send([stamp("6", { epoch_id: "ep_ann2" }), stamp("7", { goal_id: "g_secretgoal" }), stamp("8", { at: "2025-01-09T00:00:00.000Z" }), stamp("0", { at: "2199-01-01T00:00:00.000Z" })]);
  assert.deepEqual(r, { accepted: 0, duplicates: 0, refused: [sha("6"), sha("7"), sha("8"), sha("0")] });
  assert.equal(count(), before);
  missing("owner", { commit: sha("6") });
});

test("nothing but metadata is accepted, and a malformed stamp stores nothing", async () => {
  const before = count();
  for (const bad of [stamp("9", { path: "CANARY-PATH" }), stamp("9", { subject: "CANARY-SUBJECT" }), stamp("9", { commit: "abc1234" }), stamp("9", { patch_id: "x" }), stamp("9", { repo_id: "ab".repeat(16) }), stamp("9", { goal_version: 1.5 }), stamp("9", { at: "yesterday" })]) {
    await assert.rejects(send([stamp("a"), bad]), (e) => e.status === 400 && !/CANARY/.test(e.message));
  }
  await assert.rejects(send(Array.from({ length: 101 }, () => stamp("a"))), (e) => e.status === 413);
  assert.equal(count(), before);
  assert.doesNotMatch(JSON.stringify(db.all("SELECT * FROM v2_stamps")), /CANARY/);
});

test("a patch id is found after a rebase, and is stored only in a form each workspace has to itself", async () => {
  const patch = "9".repeat(40);
  await send([stamp("b", { patch_id: patch })]);
  await send([stamp("b", { patch_id: patch, epoch_id: "ep_other", goal_id: "g_othergoal" })], KEY.other, DEV, "ws_b");
  missing("owner", { commit: sha("c") });
  assert.equal(find("owner", { patch_id: patch })[0].goal_version, 3);
  const kept = db.all("SELECT patch_key FROM v2_stamps WHERE patch_key IS NOT NULL").map((r) => r.patch_key);
  assert.equal(new Set(kept).size, 2, "two workspaces, two values");
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((x) => x.isFile())) assert.equal(readFileSync(path.join(f.parentPath, f.name)).includes(patch), false, f.name);
});

test("a goal the person can't read, and a workspace they are not in, answer like an unknown commit", async () => {
  await send([stamp("d", { epoch_id: "ep_secret", goal_id: "g_secretgoal" })], KEY.secret);
  assert.equal(find("dev", { commit: sha("d") }).length, 1);
  missing("viewer", { commit: sha("d") });
  missing("viewer", { commit: sha("0") });
  missing("outside", { commit: sha("1") });
  missing("readonly", { commit: sha("d") });
  const asViewer = find("readonly", { commit: sha("1") })[0];
  assert.deepEqual([asViewer.goal_version, asViewer.model, asViewer.harness], [3, null, null], "a workspace viewer");
  const [seen] = find("viewer", { commit: sha("1") });
  assert.deepEqual([seen.goal_version, seen.model, seen.harness], [3, null, null], "no activity detail outside the goal's team");
  assert.deepEqual(Object.keys(seen).sort(), ["evidence_class", "goal", "goal_version", "harness", "model", "version_current_at"]);
  for (const q of [{}, { commit: sha("1"), patch_id: sha("1") }, { commit: "abc" }]) assert.throws(() => find("owner", q), (e) => e.status === 400);
});

test("a commit from a period that has closed is still taken, and one from after it only while another was open", async () => {
  const key = "j".repeat(43);
  session("ws_a", key, "ep_first", "g_shipgoal");
  const end = "2025-01-10T02:00:00.000Z";
  const from = "2025-01-10T04:00:00.000Z";
  db.run("UPDATE v2_epochs SET ends_at = ? WHERE epoch_id = 'ep_first'", end);
  db.run("INSERT INTO v2_epochs (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, cause, authority, created_at) VALUES ('ws_a', ?, 'ep_second', 'g_shipgoal', 3, ?, 'manual', 'own', ?)", key, from, from);
  const at = (c, t) => stamp(c, { epoch_id: "ep_first", at: t });
  const r = await send([at("1", AT), at("2", "2025-01-10T03:00:00.000Z"), at("3", "2025-01-10T05:00:00.000Z")], key);
  assert.deepEqual(r, { accepted: 2, duplicates: 0, refused: [sha("2")] });
  db.run("DELETE FROM v2_sessions WHERE session_key = ?", key);
});

test("when the person leaves or deletes their account the stamps stay with the session and hold nothing that names them", async () => {
  const key = "k".repeat(43);
  session("ws_b", key, "ep_left", "g_othergoal");
  await send([stamp("4", { epoch_id: "ep_left", goal_id: "g_othergoal" })], key, DEV, "ws_b");
  db.exec("SAVEPOINT left");
  pseudonymise(db.sql, "ws_b", "dev", new Date().toISOString(), "stamp-test-secret");
  const kept = db.all("SELECT * FROM v2_stamps WHERE session_key = ?", key);
  assert.equal(kept.length, 1);
  assert.ok(!Object.values(kept[0]).some((v) => ["dev", "d_dev", "dev@example.test"].includes(v)));
  assert.equal(find("owner", { commit: sha("4") }, "ws_b").length, 1);
  db.exec("ROLLBACK TO left; RELEASE left");
});

test("a real account deletion keeps the stamps with the session and leaves nothing that names the person", async () => {
  const key = "l".repeat(43);
  session("ws_b", key, "ep_deleted", "g_othergoal");
  db.exec("PRAGMA foreign_keys = ON");
  db.run("INSERT INTO ba_user VALUES ('gone', 'Gone Person', 'gone@example.test')");
  db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES ('ws_b', 'gone', 'member', ?)", T0);
  db.run("INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES ('d_gone', 'gone', 'Gone Mac', 'k_gone', ?)", T0);
  db.run("INSERT INTO v2_device_grants (device_id, ws_id) VALUES ('d_gone', 'ws_b')");
  db.run("UPDATE v2_sessions SET user_id = 'gone', device_id = 'd_gone' WHERE session_key = ?", key);
  const dev = device("gone", "d_gone", "ws_b");
  assert.equal((await send([stamp("7", { epoch_id: "ep_deleted", goal_id: "g_othergoal" })], key, dev, "ws_b")).accepted, 1);
  await deleteAccount({ kind: "web", user: { id: "gone", email: "gone@example.test" } }, "gone@example.test");
  const [kept] = db.all("SELECT * FROM v2_stamps WHERE session_key = ?", key);
  assert.ok(kept, "it stays with the session other people's totals rely on");
  assert.doesNotMatch(JSON.stringify(kept), /gone|d_gone|Gone/);
  assert.notEqual(db.get("SELECT user_id FROM v2_sessions WHERE session_key = ?", key).user_id, "gone");
  assert.equal(find("owner", { commit: sha("7") }, "ws_b").length, 1);
  // Their old credentials send nothing more, and the stamps still go with the session.
  await assert.rejects(send([stamp("8", { epoch_id: "ep_deleted", goal_id: "g_othergoal" })], key, dev, "ws_b"), (e) => [403, 404, 409].includes(e.status));
  db.run("DELETE FROM v2_sessions WHERE session_key = ?", key);
  assert.equal(count(`session_key = '${key}'`), 0);
});

test("a viewer's commits are not kept: only the ones made while their role could share", async () => {
  const key = "m".repeat(43);
  session("ws_a", key, "ep_viewer", "g_shipgoal");
  const at = (c, t) => stamp(c, { epoch_id: "ep_viewer", at: t });
  const demoted = "2025-01-10T06:00:00.000Z";
  db.run("UPDATE v2_members SET role = 'viewer' WHERE ws_id = 'ws_a' AND user_id = 'dev'");
  db.run("INSERT INTO v2_audit (ws_id, actor_id, action, object_id, at) VALUES ('ws_a', 'owner', 'member.role_changed', 'dev', ?)", demoted);
  const r = await send([at("1", "2025-01-10T05:59:59.000Z"), at("2", demoted), at("3", "2025-01-10T07:00:00.000Z")], key);
  assert.deepEqual(r, { accepted: 1, duplicates: 0, refused: [sha("2"), sha("3")] });
  // Without that audit row nothing says when, so nothing counts, as for usage.
  db.run("DELETE FROM v2_audit WHERE object_id = 'dev' AND action = 'member.role_changed'");
  assert.deepEqual((await send([at("4", "2025-01-10T05:00:00.000Z")], key)).refused, [sha("4")]);
  db.run("UPDATE v2_members SET role = 'member' WHERE ws_id = 'ws_a' AND user_id = 'dev'");
  db.run("DELETE FROM v2_sessions WHERE session_key = ?", key);
});

test("a person removed after the request came in stores nothing, and removing their shared sessions takes the stamps", async () => {
  const key = "n".repeat(43);
  session("ws_a", key, "ep_removed", "g_shipgoal");
  const before = pp("dev"); // what the route read when the request came in
  db.run("DELETE FROM v2_members WHERE ws_id = 'ws_a' AND user_id = 'dev'");
  await assert.rejects(ingestStamps(before, DEV, key, { stamps: [stamp("5", { epoch_id: "ep_removed" })] }), (e) => [403, 404].includes(e.status));
  assert.equal(count(`session_key = '${key}'`), 0);
  db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES ('ws_a', 'dev', 'member', ?)", T0);
  assert.equal((await send([stamp("5", { epoch_id: "ep_removed" })], key)).accepted, 1);
  // Only this session is theirs while their sessions are removed.
  db.run("UPDATE v2_sessions SET user_id = 'viewer' WHERE ws_id = 'ws_a' AND session_key = ?", key);
  assert.equal(deleteMemberSessions("ws_a", "viewer"), 1);
  assert.equal(count(`session_key = '${key}'`), 0);
});

test("a stopped session sends no more, and deleting its shared history deletes its stamps", async () => {
  db.run("UPDATE v2_sessions SET state = 'stopped', stopped_at = ? WHERE session_key = ?", AT, KEY.ann2);
  await assert.rejects(send([stamp("e", { epoch_id: "ep_ann2" })], KEY.ann2), (e) => e.status === 409 && e.code === "sharing_stopped");
  assert.equal(count(`session_key = '${KEY.dev}'`) > 0, true);
  await deleteSession(pp("dev"), DEV, KEY.dev);
  assert.equal(count(`session_key = '${KEY.dev}'`), 0);
  missing("owner", { commit: sha("1") });
});

test("stamps go with their session after 13 months, and with a purged workspace", async () => {
  assert.equal(count(`session_key = '${KEY.ann2}'`), 1);
  await runRetention(db.sql, db.tx, new Date("2026-01-09T00:00:00.000Z"), { secret: "stamp-test-secret" });
  assert.equal(count(`session_key = '${KEY.ann2}'`), 1, "12 months on it is still there");
  await runRetention(db.sql, db.tx, new Date("2026-03-01T00:00:00.000Z"), { secret: "stamp-test-secret" });
  assert.equal(count(`session_key = '${KEY.ann2}'`), 0);
  session("ws_b", "h".repeat(43), "ep_last", "g_othergoal");
  db.run("INSERT INTO v2_stamps (ws_id, session_key, commit_sha, epoch_id, goal_id, at, received_at) VALUES ('ws_b', ?, ?, 'ep_last', 'g_othergoal', ?, ?)", "h".repeat(43), sha("f"), AT, AT);
  purgeWorkspace(db.sql, "ws_b");
  assert.equal(count("ws_id = 'ws_b'"), 0);
});

test("a database below the stamps schema says so, and a lookup there answers as for an unknown commit", async () => {
  session("ws_a", "i".repeat(43), "ep_low", "g_shipgoal");
  db.exec("PRAGMA user_version = 40");
  try {
    await assert.rejects(send([stamp("a", { epoch_id: "ep_low" })], "i".repeat(43)), (e) => e.status === 409 && e.code === "stamps_unavailable");
    missing("owner", { commit: sha("a") });
  } finally {
    db.exec("PRAGMA user_version = 42");
  }
});
