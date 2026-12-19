#!/usr/bin/env node
// The read-only goal registry bridge (docs/v2/GOAL-REGISTRY.md) against the real migrations and goal code. All accounts,
// workspaces and goals are test data. No server, network or real profile.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import os from "node:os";

// The secret is set per test so the instance identity can be checked; captcha is unused here.
const fixtures = new Map([
  [new URL("../lib/secret.ts", import.meta.url).href, "export const secret = () => process.env.TEST_REGISTRY_SECRET; export const signPayload = () => { throw new Error(\"unused test fixture\"); };"],
  [new URL("../lib/v2/captcha.ts", import.meta.url).href, 'export const requireCaptcha = () => { throw new Error("unused test fixture"); };'],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)) {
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
      // Type stripping cannot run constructor parameter properties. Keep the original error helpers.
      const source = readFileSync(new URL(url), "utf8").replaceAll("public ", "").replace("super(message ?? code);", "super(message ?? code); Object.assign(this, { status, code, extra });");
      return { format: "module-typescript", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const db = await import("../lib/v2/db.ts");
const { memberPrincipal } = await import("../lib/v2/workspaces.ts");
const { createGoal, newGoalVersion } = await import("../lib/v2/goals.ts");
const { goalRegistry, registryInstanceId, registryEnabled } = await import("../lib/v2/goal-registry.ts");
const { projectionId, viewDigest, viewEncoding, REGISTRY_CONTRACT } = await import("../lib/v2/goal-registry-codec.ts");
let pass = 0;
let fail = 0;

async function test(name, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "align-goal-registry-"));
  const keys = ["HOSTED", "ALIGN_DATA_DIR", "ALIGN_GOAL_REGISTRY", "TEST_REGISTRY_SECRET"];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOSTED: "1", ALIGN_DATA_DIR: dir, ALIGN_GOAL_REGISTRY: "1", TEST_REGISTRY_SECRET: "registry-test-secret-one" });
  try {
    db.exec("CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY)");
    db.migrate();
    const at = new Date().toISOString();
    db.run("INSERT INTO ba_user VALUES (?, ?, ?), (?, ?, ?)", "test-owner", "Test owner", "owner@example.test", "test-member", "Test member", "member@example.test");
    for (const ws of ["test-ws", "test-ws-two"]) db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES (?, ?, ?, ?)", ws, "Test workspace", "test-owner", at);
    db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES ('test-ws', 'test-owner', 'owner', ?), ('test-ws', 'test-member', 'member', ?), ('test-ws-two', 'test-owner', 'owner', ?)", at, at, at);
    await fn({ owner: memberPrincipal("test-ws", "test-owner"), member: memberPrincipal("test-ws", "test-member") });
    pass++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    fail++;
    console.log(`FAIL  ${name}  ${e.stack ?? e}`);
  } finally {
    globalThis.__alignV2Db?.domain.close();
    globalThis.__alignV2Db?.auth.close();
    delete globalThis.__alignV2Db;
    delete globalThis.__alignV2Touches;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  }
}

await test("fixed vectors: encoding, view digest and projection id match test/fixtures/align-goal-registry-v1.json", async () => {
  const { contract, vectors } = JSON.parse(readFileSync(new URL("../test/fixtures/align-goal-registry-v1.json", import.meta.url), "utf8"));
  assert.equal(contract, REGISTRY_CONTRACT);
  assert.ok(vectors.length > 0);
  for (const v of vectors) {
    assert.equal(viewEncoding(v.registry_instance_id, v.workspace_id, v.goal), v.encoding, v.name);
    assert.equal(viewDigest(v.registry_instance_id, v.workspace_id, v.goal), v.view_digest, v.name);
    assert.equal(projectionId(v.registry_instance_id, v.workspace_id, v.goal.id), v.projection_id, v.name);
  }
  // Unsafe versions and ill-formed Unicode are refused, never digested.
  const v = vectors[0];
  for (const goal of [{ ...v.goal, version: Number.MAX_SAFE_INTEGER + 1 }, { ...v.goal, title: "bad\ud800" }, { ...v.goal, measures: [{ id: "m", text: "bad\udfff", target: null }] }, { ...v.goal, visibility: "pod" }]) {
    assert.throws(() => viewDigest(v.registry_instance_id, v.workspace_id, goal));
  }
});

await test("off unless ALIGN_GOAL_REGISTRY=1: the snapshot is refused 404", async ({ owner }) => {
  for (const value of [undefined, "0", "true", ""]) {
    if (value === undefined) delete process.env.ALIGN_GOAL_REGISTRY;
    else process.env.ALIGN_GOAL_REGISTRY = value;
    assert.equal(registryEnabled(), false, String(value));
    assert.throws(() => goalRegistry(owner), (e) => e.status === 404);
  }
});

await test("identity: a version 8 UUID from the server secret, the same on every read, different under another secret", async () => {
  const first = registryInstanceId();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(registryInstanceId(), first);
  process.env.TEST_REGISTRY_SECRET = "registry-test-secret-two";
  assert.notEqual(registryInstanceId(), first);
  assert.ok(!first.includes("registry-test-secret"));
});

await test("each person sees only the goals and relations they may read, with their own view digest", async ({ owner, member }) => {
  const hidden = await createGoal(owner, { title: "PRIVATE CANARY", visibility: "private" });
  const later = await createGoal(owner, { title: "Z later" });
  const goal = await createGoal(owner, { title: "Public outcome", measures: [{ text: "Pass", target: null }], depends_on: [later.id, hidden.id] });
  const at = "2030-01-01T00:00:00.000Z";
  const mine = goalRegistry(owner, at);
  assert.equal(mine.contract, REGISTRY_CONTRACT);
  assert.equal(mine.workspace_id, "test-ws");
  assert.equal(mine.observed_at, at);
  assert.equal(mine.registry_instance_id, registryInstanceId());
  assert.equal(mine.goals.length, 3);
  const ownerGoal = mine.goals.find((g) => g.id === goal.id);
  assert.deepEqual(ownerGoal.depends_on, [hidden.id, later.id].sort());
  assert.deepEqual(ownerGoal.external_ref, {
    registry_instance_id: mine.registry_instance_id, workspace_id: "test-ws", goal_id: goal.id, goal_version: 1,
    owner_id: "test-owner", view_digest: viewDigest(mine.registry_instance_id, "test-ws", ownerGoal), observed_at: at,
  });
  const theirs = goalRegistry(member, at);
  const wire = JSON.stringify(theirs);
  assert.ok(!wire.includes(hidden.id) && !wire.includes("PRIVATE CANARY"), "a private goal and its id never reach another person");
  const memberGoal = theirs.goals.find((g) => g.id === goal.id);
  assert.deepEqual(memberGoal.depends_on, [later.id]);
  assert.notEqual(memberGoal.external_ref.view_digest, ownerGoal.external_ref.view_digest, "a different view has a different digest");
  // Another workspace's snapshot names only its own goals.
  assert.deepEqual(goalRegistry(memberPrincipal("test-ws-two", "test-owner"), at).goals, []);
});

await test("a new goal version changes the version and digest the snapshot reports", async ({ owner }) => {
  const goal = await createGoal(owner, { title: "Outcome", measures: [{ text: "Pass", target: null }] });
  const before = goalRegistry(owner).goals.find((g) => g.id === goal.id);
  await newGoalVersion(owner, goal.id, { version: goal.version, title: "Changed outcome", measures: [{ id: goal.measures[0].id, text: "Pass again", target: "2" }] });
  const after = goalRegistry(owner).goals.find((g) => g.id === goal.id);
  assert.equal(after.external_ref.goal_version, before.external_ref.goal_version + 1);
  assert.equal(after.measures[0].id, goal.measures[0].id);
  assert.notEqual(after.external_ref.view_digest, before.external_ref.view_digest);
});

console.log(`\ntest-goal-registry: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
