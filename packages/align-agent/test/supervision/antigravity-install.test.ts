import assert from "node:assert/strict";
import test from "node:test";
import { hooksObject, stripHooks } from "../../src/supervision/install/install.ts";
import { hasCommandHooks } from "../../src/adapters/shared/command-hooks.ts";
import { antigravityHookCommand } from "../../src/adapters/antigravity.ts";

const node = "/synthetic/John's tools/node";
const script = "/synthetic/A's setup/bin/current/hook.js";

test("Antigravity groups only tool hooks, including in observation mode", () => {
  for (const home of [undefined, "/synthetic/observer"]) {
    const hooks = hooksObject(node, script, "antigravity", home);
    const suffix = home ? " --observe '/synthetic/observer'" : "";
    for (const event of ["SessionStart", "PreInvocation", "Stop", "PreToolUse", "PostToolUse"]) {
      const handler = { type: "command", command: antigravityHookCommand(node, script, event) + suffix, timeout: 5 };
      const tool = event === "PreToolUse" || event === "PostToolUse";
      assert.deepEqual(hooks[event], tool ? [{ matcher: "*", hooks: [handler] }] : [handler], event);
    }
  }
  for (const harness of ["claude", "codex", "cursor", "gemini-cli"] as const) {
    for (const entries of Object.values(hooksObject(node, script, harness))) {
      assert.ok(entries.every(entry => "hooks" in entry), harness);
    }
  }
});

test("upgrades remove old and new commands without consuming a sibling observer or user commands", () => {
  const command = antigravityHookCommand(node, script, "Stop");
  const old = { type: "command", command };
  const user = { type: "command", command: "echo " + command };
  const observer = { type: "command", command: command + " --observe '/synthetic/other'" };
  const hooks = { Stop: [old, user, observer, { hooks: [old, user] }, null] };
  assert.equal(stripHooks(hooks, script), 2);
  assert.deepEqual(hooks.Stop, [user, observer, { hooks: [user] }, null]);
  assert.equal(stripHooks(hooks, script), 0);
  assert.equal(stripHooks(hooks, new Set([observer.command])), 1);
  assert.deepEqual(hooks.Stop, [user, { hooks: [user] }, null]);
});

test("health checks require each supported event in its own slot and format", () => {
  const expected = hooksObject(node, script, "antigravity");
  const actual = structuredClone(expected);
  assert.ok(hasCommandHooks(actual, expected));
  assert.ok(!hasCommandHooks(hooksObject(node, script, "antigravity", "/synthetic/observer"), expected));
  assert.ok(!hasCommandHooks({ ...actual, Stop: [{ hooks: actual.Stop }] }, expected));
  assert.ok(!hasCommandHooks({ ...actual, Stop: actual.SessionStart }, expected));
  actual.Stop.push(...actual.Stop);
  assert.ok(!hasCommandHooks(actual, expected));
  delete actual.SessionStart;
  assert.ok(!hasCommandHooks(actual, expected));
});

test("an installation path containing the harness name does not change ownership", () => {
  const path = "/synthetic/old antigravity build/it's here/hook.js";
  for (const harness of ["claude", "codex", "gemini-cli", "antigravity"] as const) {
    const hooks = hooksObject(node, path, harness);
    const count = Object.keys(hooks).length;
    assert.equal(stripHooks(hooks, path), count, harness);
    assert.deepEqual(hooks, {});
  }
});

test("health checks accept shared tool groups but reject mixed legacy duplicates", () => {
  const expected = hooksObject(node, script, "antigravity");
  const group = expected.PreToolUse[0];
  assert.ok("hooks" in group);
  const user = { type: "command", command: "echo user" };
  const merged = { matcher: "*", hooks: [user, ...group.hooks] };
  assert.ok(hasCommandHooks({ ...expected, PreToolUse: [merged] }, expected));
  assert.ok(!hasCommandHooks({ ...expected, PreToolUse: [merged, group] }, expected));
  assert.ok(!hasCommandHooks({ ...expected, Stop: [...expected.Stop, { hooks: expected.Stop }] }, expected));
  assert.ok(!hasCommandHooks({ ...expected, PreToolUse: [{ ...merged, matcher: "Read" }] }, expected));
});

test("custom matcher metadata and commands mentioning the hook path survive removal", () => {
  const path = "/synthetic/bin/current/hook.js";
  const user = [
    { type: "command", command: "echo " + path },
    { type: "command", command: "node " + path + ".backup antigravity PreToolUse" },
    { type: "command", command: "'node' '" + path + "' codex PreToolUse && echo ok" },
    { type: "command", command: "'node' '" + path + "' claude PreToolUse --observe '/other'" },
  ];
  const group = { matcher: "Read", description: "local", hooks: user };
  const owned = { type: "command", command: antigravityHookCommand(node, path, "PreToolUse"), timeout: 20 };
  const legacy = { type: "command", command: "node " + path + " claude PreToolUse --post-tool-use" };
  const hooks = { PreToolUse: [{ ...group, hooks: [owned, ...user, legacy] }] };
  assert.equal(stripHooks(hooks, path), 2);
  assert.deepEqual(hooks.PreToolUse, [group]);
  assert.equal(stripHooks(hooks, path), 0);
});

test("a quoted wrapper, a different handler type and an observer are never workspace hooks", () => {
  const path = "/synthetic/current/hook.js";
  const actual = { type: "command", command: antigravityHookCommand(node, path, "Stop") };
  const other = [
    { type: "command", command: "'echo' '" + path + "' antigravity Stop" },
    { type: "prompt", command: actual.command },
    { type: "command", command: actual.command + " --observe '/other'" },
  ];
  const old = { type: "command", command: "node '" + path + "' antigravity Stop" };
  const hooks = { Stop: [{ hooks: [...other, actual, old] }] };
  assert.equal(stripHooks(hooks, path), 2);
  assert.deepEqual(hooks.Stop, [{ hooks: other }]);
});

test("health and uninstall agree on non-command entries with a matching string", () => {
  const expected = hooksObject(node, script, "antigravity");
  const [stop] = expected.Stop;
  assert.ok("command" in stop);
  const unrelated = [{ ...stop, type: "other" }, { ...stop, hooks: null }];
  const installed = { ...expected, Stop: [...unrelated, stop] };
  assert.equal(hasCommandHooks(installed, expected), true);
  stripHooks(installed, script);
  assert.deepEqual(installed, { Stop: unrelated });
});
