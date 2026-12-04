import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GATE_SHIM_PATH, inspectCompiledGateShim } from "../../src/supervision/install/gate-doctor.ts";
import { GATE_FIXTURE_CONFIG, installFixtureGate, makeGateFixtureDirectory, previewFixtureGateInstall,
  publishFixtureGateSnapshot, uninstallFixtureGate } from "../../src/supervision/install/gate-install.ts";

const pkg = fileURLToPath(new URL("../../", import.meta.url));
const native = path.join(pkg, GATE_SHIM_PATH);
const skip = !["darwin", "linux"].includes(process.platform) || undefined;
const optional = skip || (process.env.ALIGN_GATE_SHIM_REQUIRED !== "1" && !fs.existsSync(native));

function fixture(t: { after(fn: () => void): void }) {
  const dir = makeGateFixtureDirectory();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("preview is read-only; fixture install is disabled, atomic, and reversible without changing sibling state", { skip: optional }, t => {
  const dir = fixture(t);
  const preview = previewFixtureGateInstall(dir);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(preview.target, path.join(dir, GATE_FIXTURE_CONFIG));
  const registration = JSON.parse(preview.config)["align-gate-fixture"];
  assert.equal(registration.enabled, false);
  assert.deepEqual(Object.keys(registration), ["enabled", "PreToolUse"]);
  assert.equal(registration.PreToolUse[0].matcher, "*");
  const sibling = path.join(dir, "other.fixture.json");
  fs.writeFileSync(sibling, "sibling");
  assert.equal(installFixtureGate(dir), preview.target);
  assert.equal(fs.readFileSync(preview.target, "utf8"), preview.config);
  assert.equal(fs.statSync(preview.target).mode & 0o777, 0o400);
  assert.throws(() => installFixtureGate(dir), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(dir).sort(), [GATE_FIXTURE_CONFIG, "other.fixture.json"]);
  assert.equal(uninstallFixtureGate(dir), true);
  assert.equal(uninstallFixtureGate(dir), false);
  fs.writeFileSync(preview.target, "unrelated", { mode: 0o400 });
  assert.throws(() => uninstallFixtureGate(dir), /non-matching/);
  assert.equal(fs.readFileSync(sibling, "utf8"), "sibling");
});

test("fixture operations reject non-fixture paths; snapshots publish once and stay private", { skip }, t => {
  const dir = fixture(t);
  const binding = { session: "fixture-session", call: "fixture-call", tool: "read_file", epoch: 1, workstream_id: "ws_sample" };
  assert.throws(() => previewFixtureGateInstall(pkg), /private Align gate fixture/);
  assert.throws(() => installFixtureGate(`${dir}/.`), /private Align gate fixture/);
  assert.throws(() => uninstallFixtureGate(path.dirname(dir)), /private Align gate fixture/);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => publishFixtureGateSnapshot(dir, binding, {}, 1000), /private Align gate fixture/);
  fs.chmodSync(dir, 0o700);
  assert.throws(() => publishFixtureGateSnapshot(dir, binding, {}, 60_001), /metadata/);
  assert.throws(() => publishFixtureGateSnapshot(dir, { ...binding, epoch: 0 }, {}, 1000), /metadata/);
  const file = publishFixtureGateSnapshot(dir, binding, {}, 1000);
  assert.throws(() => publishFixtureGateSnapshot(dir, { ...binding, epoch: 2 }, {}, 1000), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o400);
  const { issued_at, expires_at, ...envelope } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(envelope, { version: 1, ...binding, policy: {} });
  assert.equal(expires_at - issued_at, 1000);
});

test("doctor requires a regular owner-executable binary with matching host format and machine", { skip: optional }, t => {
  const dir = fixture(t);
  const target = path.join(dir, GATE_SHIM_PATH);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  assert.equal(inspectCompiledGateShim(dir).level, "action");
  const bytes = fs.readFileSync(native);
  fs.writeFileSync(target, bytes.subarray(0, 4), { mode: 0o700 });
  assert.equal(inspectCompiledGateShim(dir).level, "action");
  fs.writeFileSync(target, bytes);
  assert.equal(inspectCompiledGateShim(dir).level, "ok");
  fs.chmodSync(target, 0o600);
  assert.equal(inspectCompiledGateShim(dir).level, "action");
  fs.chmodSync(target, 0o700);
  if (process.platform === "darwin") bytes.writeUInt32LE(0x12, 4);
  else bytes.writeUInt16LE(0x12, 18);
  fs.writeFileSync(target, bytes);
  assert.equal(inspectCompiledGateShim(dir).level, "action");
  fs.unlinkSync(target);
  fs.symlinkSync(native, target);
  assert.equal(inspectCompiledGateShim(dir).level, "action");
});
