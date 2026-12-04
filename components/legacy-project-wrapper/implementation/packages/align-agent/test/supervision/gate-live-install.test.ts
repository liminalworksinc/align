import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { GATE_SHIM_PATH } from "../../src/supervision/install/gate-doctor.ts";
import { GATE_FIXTURE_SNAPSHOT, makeGateFixtureDirectory, publishFixtureGateSnapshot,
  sweepExpiredFixtureGateSnapshot } from "../../src/supervision/install/gate-install.ts";
import { STAGED_GATE_RECEIPT, STAGED_GATE_REGISTRY, installStagedGate, previewStagedGate, statusStagedGate,
  uninstallStagedGate } from "../../src/supervision/install/gate-live-install.ts";

const pkg = fileURLToPath(new URL("../../", import.meta.url));
const shim = path.join(pkg, GATE_SHIM_PATH);
const skip = !["darwin", "linux"].includes(process.platform) || undefined;
const optional = skip || (process.env.ALIGN_GATE_SHIM_REQUIRED !== "1" && !fs.existsSync(shim));
const binding = { session: "fixture-session", call: "fixture-call", tool: "delegate_fixture", epoch: 3, workstream_id: "ws_fixture" };
const policy = { routing: { mode: "enforce" as const, nativeDelegationTools: [binding.tool] } };
const registrySeed = '  {\r\n  "another-hook" : { "enabled": true, "PreToolUse": [{ "matcher": "run_command", "hooks": [{ "command": "test -d ." }] }] }\r\n}\r\n';

function fixture(t: TestContext) {
  const dir = makeGateFixtureDirectory();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(file: string, text: string): void {
  fs.writeFileSync(file, text, { flag: "wx", mode: 0o400 });
}

function change(file: string, text: string): void {
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0o400);
}

function invoke(dir?: string, overrides = {}, input = JSON.stringify({ hookEventName: "PreToolUse", conversationId: binding.session,
  toolCall: { id: binding.call, name: binding.tool, args: {} } })) {
  // The disposable launcher supplies only explicit expected test values, not host env.
  const result = spawnSync(shim, [], { input, encoding: "utf8", timeout: 3000, env: dir ? {
    ALIGN_GATE_FIXTURE_DIR: dir, ALIGN_GATE_EXPECTED_SESSION: binding.session, ALIGN_GATE_EXPECTED_CALL: binding.call,
    ALIGN_GATE_EXPECTED_EPOCH: String(binding.epoch), ALIGN_GATE_EXPECTED_WORKSTREAM: binding.workstream_id, ...overrides,
  } : {} });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("disposable preview and status are read-only, with a disabled exact registration and no discovery file", { skip: optional }, t => {
  const dir = fixture(t);
  const preview = previewStagedGate(dir);
  assert.equal(preview.target, path.join(dir, STAGED_GATE_REGISTRY));
  assert.equal(preview.state, "ready");
  assert.equal(statusStagedGate(dir), "ready");
  assert.deepEqual(fs.readdirSync(dir), []);
  const entry = JSON.parse(preview.config)["align-gate-fixture"];
  assert.deepEqual(entry, { enabled: false, PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `'${shim.replaceAll("'", "'\\''")}'`, timeout: 1 }] }] });
  assert.throws(() => installStagedGate(pkg), /private Align gate fixture/);
  assert.throws(() => previewStagedGate(`${dir}/.`), /private Align gate fixture/);
  assert.equal(statusStagedGate(path.dirname(dir)), "conflict");
});

test("install saves timestamped original, preserves siblings, and uninstall restores exact bytes", { skip: optional }, t => {
  const dir = fixture(t);
  const target = path.join(dir, STAGED_GATE_REGISTRY);
  const sibling = path.join(dir, "sibling.json");
  seed(target, registrySeed);
  seed(sibling, "leave untouched\n");
  const preview = previewStagedGate(dir);
  const { changed, backup } = installStagedGate(dir);
  assert.equal(changed, true);
  assert.match(backup!, /^gate-hooks\.backup\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.[0-9a-f-]{36}\.json$/);
  assert.equal(statusStagedGate(dir), "staged-disabled");
  assert.equal(fs.readFileSync(target, "utf8"), preview.config);
  assert.ok(preview.config.endsWith(registrySeed.slice(registrySeed.indexOf("{") + 1)));
  assert.deepEqual(JSON.parse(preview.config)["another-hook"], JSON.parse(registrySeed)["another-hook"]);
  const backupFile = path.join(dir, backup!);
  const receipt = path.join(dir, STAGED_GATE_RECEIPT);
  for (const filename of [target, backupFile, receipt]) assert.equal(fs.statSync(filename).mode & 0o777, 0o400);
  assert.equal(fs.readFileSync(backupFile, "utf8"), registrySeed);
  const before = fs.readdirSync(dir).sort();
  assert.deepEqual(installStagedGate(dir), { changed: false, backup });
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.equal(uninstallStagedGate(dir), true);
  assert.equal(uninstallStagedGate(dir), false);
  assert.equal(statusStagedGate(dir), "ready");
  assert.equal(fs.readFileSync(target, "utf8"), registrySeed);
  assert.equal(fs.readFileSync(sibling, "utf8"), "leave untouched\n");
  assert.deepEqual(fs.readdirSync(dir).sort(), [backup, STAGED_GATE_REGISTRY, "sibling.json"].sort());
});

test("a new rehearsal rolls back to absence; an interrupted install requires explicit cleanup", { skip: optional }, t => {
  const dir = fixture(t);
  const target = path.join(dir, STAGED_GATE_REGISTRY);
  assert.deepEqual(installStagedGate(dir), { changed: true, backup: null });
  assert.equal(uninstallStagedGate(dir), true);
  assert.deepEqual(fs.readdirSync(dir), []);
  seed(target, "{}\n");
  const { backup } = installStagedGate(dir);
  // Simulate the backup/receipt having been committed but not registry publication.
  change(target, "{}\n");
  assert.equal(statusStagedGate(dir), "rollback-pending");
  assert.throws(() => installStagedGate(dir), /conflict/);
  assert.equal(uninstallStagedGate(dir), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), [backup, STAGED_GATE_REGISTRY].sort());
  assert.equal(fs.readFileSync(target, "utf8"), "{}\n");
});

test("registry conflicts and non-private files are never replaced or rolled back", { skip: optional }, t => {
  const dir = fixture(t);
  const target = path.join(dir, STAGED_GATE_REGISTRY);
  for (const malformed of ['{"align-gate-fixture":{"enabled":true}}', '[{}]', '{"hook":false}', '{partial']) {
    seed(target, malformed);
    assert.equal(statusStagedGate(dir), "conflict");
    assert.throws(() => installStagedGate(dir));
    assert.deepEqual(fs.readdirSync(dir), [STAGED_GATE_REGISTRY]);
    assert.equal(fs.readFileSync(target, "utf8"), malformed);
    fs.unlinkSync(target);
  }
  const sibling = path.join(dir, "sibling");
  seed(sibling, registrySeed);
  fs.symlinkSync(sibling, target);
  assert.equal(statusStagedGate(dir), "conflict");
  assert.throws(() => installStagedGate(dir));
  assert.throws(() => uninstallStagedGate(dir));
  assert.equal(fs.readFileSync(sibling, "utf8"), registrySeed);
  fs.unlinkSync(target);
  fs.linkSync(sibling, target);
  assert.throws(() => installStagedGate(dir), /incompatible/);
  fs.unlinkSync(target);
  seed(target, registrySeed);
  const { backup } = installStagedGate(dir);
  const expected = fs.readFileSync(target, "utf8");
  change(target, registrySeed.replace("another-hook", "operator-edit"));
  assert.equal(statusStagedGate(dir), "conflict");
  assert.throws(() => uninstallStagedGate(dir), /conflict/);
  assert.match(fs.readFileSync(target, "utf8"), /operator-edit/);
  change(target, expected);
  change(path.join(dir, backup!), "offline backup edit");
  assert.equal(statusStagedGate(dir), "conflict");
  assert.throws(() => uninstallStagedGate(dir), /conflict/);
  assert.equal(fs.readFileSync(target, "utf8"), expected);
});

test("fixture snapshots are scoped, atomic, TTL-bounded and swept only after expiry", { skip }, t => {
  const dir = fixture(t);
  assert.equal(sweepExpiredFixtureGateSnapshot(dir), "absent");
  for (const invalid of [{ call: "no\n" }, { tool: "delegate-fixture\n" }, { workstream_id: "ws_a\n" }, { epoch: 0 }]) {
    assert.throws(() => publishFixtureGateSnapshot(dir, { ...binding, ...invalid }, policy, 3), /metadata/);
  }
  assert.throws(() => publishFixtureGateSnapshot(dir, binding, policy, 60_001), /metadata/);
  const time = t.mock.method(Date, "now", () => 1_700_000_000_000);
  const target = publishFixtureGateSnapshot(dir, binding, policy, 30_000);
  assert.throws(() => publishFixtureGateSnapshot(dir, binding, policy, 30_000), { code: "EEXIST" });
  assert.equal(fs.statSync(target).mode & 0o777, 0o400);
  const data = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.deepEqual(data, { version: 1, ...binding, issued_at: 1_700_000_000_000, expires_at: 1_700_000_030_000, policy });
  assert.equal(sweepExpiredFixtureGateSnapshot(dir), "current");
  seed(path.join(dir, "other"), "leave untouched");
  time.mock.mockImplementation(() => 1_700_000_030_000);
  assert.equal(sweepExpiredFixtureGateSnapshot(dir), "removed");
  assert.equal(sweepExpiredFixtureGateSnapshot(dir), "absent");
  assert.deepEqual(fs.readdirSync(dir), ["other"]);
  fs.symlinkSync(path.join(dir, "other"), target);
  assert.throws(() => sweepExpiredFixtureGateSnapshot(dir));
  fs.unlinkSync(target);
  seed(target, '{"unexpected":true}');
  assert.throws(() => sweepExpiredFixtureGateSnapshot(dir), /envelope/);
  assert.equal(fs.readFileSync(target, "utf8"), '{"unexpected":true}');
});

test("direct native fixture emits zero stdout except a static deny for an exact enforcing match", { skip: optional }, t => {
  assert.equal(invoke().stdout, "");
  const dir = fixture(t);
  assert.equal(invoke(dir).stdout, "");
  assert.equal(invoke(dir, {}, "{").stdout, "");
  const observe = fixture(t);
  publishFixtureGateSnapshot(observe, binding, { routing: { ...policy.routing, mode: "observe" } }, 60_000);
  assert.equal(invoke(observe).stdout, "");
  const file = publishFixtureGateSnapshot(dir, binding, policy, 60_000);
  const enforced = invoke(dir);
  assert.equal(enforced.stdout, JSON.stringify({ decision: "deny", reason: "Use the workstream's approved delegation route." }));
  assert.equal(enforced.stderr, "");
  for (const mismatch of [{ ALIGN_GATE_EXPECTED_SESSION: "other" }, { ALIGN_GATE_EXPECTED_CALL: "other" },
    { ALIGN_GATE_EXPECTED_EPOCH: "4" }, { ALIGN_GATE_EXPECTED_WORKSTREAM: "ws_other" }]) {
    const result = invoke(dir, mismatch);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "align-gate-preview: internal_error\n");
  }
  assert.equal(invoke(dir, {}, JSON.stringify({ hookEventName: "PreToolUse", conversationId: binding.session,
    toolCall: { id: binding.call, name: "read_file", args: {} } })).stdout, "");
  fs.unlinkSync(file);
  const now = t.mock.method(Date, "now", () => 1_700_000_000_000);
  assert.equal(publishFixtureGateSnapshot(dir, binding, policy, 30_000), path.join(dir, GATE_FIXTURE_SNAPSHOT));
  now.mock.restore();
  assert.equal(invoke(dir).stdout, "");
  assert.equal(sweepExpiredFixtureGateSnapshot(dir), "removed");
});
