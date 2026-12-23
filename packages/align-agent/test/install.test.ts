// `align install` / `uninstall` against sandboxed CLAUDE_CONFIG_DIR and CODEX_HOME.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { FakeServer } from "./fake-server.ts";
import { makeEnv, runCli, type TestEnv } from "./helpers.ts";

const envs: TestEnv[] = [];
after(() => envs.forEach((e) => e.cleanup()));

const USER_SETTINGS = {
  model: "opus",
  permissions: { allow: ["Bash(npm test)"] },
  env: { MY_VAR: "keep", OTEL_METRICS_EXPORTER: "prometheus" },
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-guard.sh", timeout: 10 }] }],
    Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
  },
};

function counts(settings: any, marker: string) {
  const out: Record<string, number> = {};
  for (const [ev, groups] of Object.entries(settings.hooks || {})) {
    out[ev] = (groups as any[]).flatMap((g) => g.hooks).filter((h: any) => String(h.command).includes(marker)).length;
  }
  return out;
}

describe("install", () => {
  test("a hook that starts during a reinstall finds a whole copy, the copy it runs from stays, and the same build is left alone", async (c) => {
    const t = makeEnv();
    envs.push(t);
    assert.equal((await runCli(t, ["install", "--claude"])).code, 0);
    const current = path.join(t.home, "bin", "current");
    const copies = () => fs.readdirSync(path.join(t.home, "bin")).filter((n) => n !== "current");
    // Another process looks for the hook's files without a break while the same version is installed again.
    const watch = spawn(process.execPath, ["-e", `
      const fs = require("node:fs"), path = require("node:path");
      const files = ["hook.js", "hooks/handlers.js", "cli.js", "package.json"].map((f) => path.join(${JSON.stringify(current)}, f));
      let missing = 0, looks = 0;
      // macOS can say "no such file" for an instant while a rename replaces a link, so a miss counts when it lasts.
      const there = () => files.every((f) => fs.existsSync(f));
      const look = () => { for (let i = 0; i < 200; i++) { looks++; if (!there() && !there()) missing++; } setImmediate(look); };
      process.stdin.once("data", () => { process.stdout.write(JSON.stringify({ missing, looks })); process.exit(0); });
      process.stdout.write("ready\\n");
      look();
    `], { stdio: ["pipe", "pipe", "inherit"] });
    // It never ends by itself, and the test runner waits for it: a check that fails below must not leave it running.
    c.after(() => watch.kill());
    let said = "";
    watch.stdout.on("data", (d) => (said += d));
    while (!said.includes("ready")) await new Promise((r) => setTimeout(r, 10));
    let left = fs.realpathSync(current);
    assert.equal((await runCli(t, ["install", "--claude"])).code, 0);
    assert.equal(fs.realpathSync(current), left, "the same build stays where it is");
    for (let i = 0; i < 3; i++) {
      left = fs.realpathSync(current);
      fs.appendFileSync(path.join(left, "cli.js"), "\n// changed\n");
      assert.equal((await runCli(t, ["install", "--claude"])).code, 0);
    }
    watch.stdin.write("stop");
    await once(watch, "close");
    const seen = JSON.parse(said.split("\n")[1]);
    assert.ok(seen.looks > 1000, said);
    assert.equal(seen.missing, 0, said);
    assert.notEqual(fs.realpathSync(current), left);
    assert.ok(fs.existsSync(path.join(left, "hook.js")), "the copy just left is still there");
    assert.equal(copies().length, 2, `older ones are gone: ${copies()}`);
  });

  test("Claude Code plugin + Codex merge, idempotent, user config untouched, uninstall reverts only Align changes", async () => {
    const t = makeEnv();
    envs.push(t);
    const settingsFile = path.join(t.claudeDir, "settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify(USER_SETTINGS, null, 2));
    const toml = 'model = "gpt-6.1-sol"\n\n[features]\nfoo = true\n\n[hooks.state."/x/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:abc"\n';
    fs.writeFileSync(path.join(t.codexHome, "config.toml"), toml);

    const dry = await runCli(t, ["install", "--claude", "--codex", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Would install the Align plugin for Claude Code/);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), USER_SETTINGS, "dry run writes nothing");
    assert.equal(fs.existsSync(path.join(t.claudeDir, "skills", "align")), false);
    assert.equal(fs.existsSync(path.join(t.codexHome, "hooks.json")), false);

    const r1 = await runCli(t, ["install", "--claude", "--codex"]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.match(r1.stdout, /trust them; Align never writes trust entries/);
    const r2 = await runCli(t, ["install", "--claude", "--codex"]);
    assert.equal(r2.code, 0, r2.stderr);

    const marker = path.join(t.home, "bin", "current", "hook.js");
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), USER_SETTINGS, "settings.json untouched: Claude Code gets a plugin instead");
    assert.equal(fs.readdirSync(t.claudeDir).some((f) => f.startsWith("settings.json.align-backup-")), false, "so no backup either");
    const plugin = path.join(t.claudeDir, "skills", "align");
    assert.equal(JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8")).name, "align");
    const ph = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"));
    assert.deepEqual(counts(ph, marker), { SessionStart: 1, UserPromptSubmit: 1, PreToolUse: 1, PostToolUse: 1, PostToolUseFailure: 1, Stop: 1, StopFailure: 1, Notification: 1 }, "one Align handler per event after two installs");
    assert.equal(ph.hooks.PreToolUse[0].matcher, "*");
    assert.equal(ph.hooks.PostToolUse[0].matcher, "*", "PostToolUse confirms an edit ran (A1-local-1)");

    const codexHooks = JSON.parse(fs.readFileSync(path.join(t.codexHome, "hooks.json"), "utf8"));
    assert.deepEqual(counts(codexHooks, marker), { SessionStart: 1, UserPromptSubmit: 1, PreToolUse: 1, Stop: 1 });
    assert.equal(fs.readFileSync(path.join(t.codexHome, "config.toml"), "utf8"), toml, "config.toml untouched (no trust entries, no telemetry)");
    assert.match(r1.stdout, /No background process/);

    // Installed hook runs from ALIGN_HOME/bin/current and derives ALIGN_HOME from its own path.
    const current = path.join(t.home, "bin", "current");
    assert.ok(fs.lstatSync(current).isSymbolicLink());
    const env = { ...t.env };
    delete env.ALIGN_HOME;
    const run = spawnSync(process.execPath, [path.join(current, "hook.js"), "claude", "UserPromptSubmit"], { input: JSON.stringify({ session_id: "s1", prompt_id: "p1", prompt: "::align status" }), env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).decision, "block");

    const status = await runCli(t, ["status"]);
    assert.match(status.stdout, /Claude Code installed; Codex installed/);
    assert.match(status.stdout, /hook file ok/);
    const doctor = await runCli(t, ["doctor"]);
    assert.match(doctor.stdout, /hook latency/);

    for (const name of ["budgets-cache", "budget-attribution", "budget-shown"]) { fs.mkdirSync(path.join(t.home, name), { recursive: true }); fs.writeFileSync(path.join(t.home, name, "record"), "test"); }
    const un = await runCli(t, ["uninstall"]);
    for (const name of ["budgets-cache", "budget-attribution", "budget-shown"]) assert.equal(fs.existsSync(path.join(t.home, name)), false, `${name} removed on uninstall`);
    assert.equal(un.code, 0, un.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), USER_SETTINGS, "settings still the user's original");
    assert.equal(fs.existsSync(plugin), false, "plugin folder removed");
    assert.equal(fs.existsSync(path.join(t.codexHome, "hooks.json")), false, "hooks.json Align created is removed when empty");
    assert.equal(fs.readFileSync(path.join(t.codexHome, "config.toml"), "utf8"), toml);
    assert.ok(fs.existsSync(t.home), "ledger kept without --purge");
    await runCli(t, ["uninstall", "--purge"]);
    assert.equal(fs.existsSync(t.home), false);
  });

  test("moves handlers an earlier Align merged into settings.json over to the plugin, keeping the user's own", async () => {
    const t = makeEnv();
    envs.push(t);
    const settingsFile = path.join(t.claudeDir, "settings.json");
    const legacy = { type: "command", command: `'/usr/bin/node' '${path.join(t.home, "bin", "current", "hook.js")}' claude Stop`, timeout: 5 };
    fs.writeFileSync(settingsFile, JSON.stringify({ ...USER_SETTINGS, hooks: { ...USER_SETTINGS.hooks, SessionStart: [{ hooks: [legacy] }] } }, null, 2));
    const r = await runCli(t, ["install", "--claude"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Removed 1 hook handlers an earlier Align added/);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), USER_SETTINGS, "legacy handler gone, user hooks kept");
    assert.ok(fs.readdirSync(t.claudeDir).some((f) => f.startsWith("settings.json.align-backup-")));
  });

  test("refuses to overwrite a skills/align folder that is not Align's", async () => {
    const t = makeEnv();
    envs.push(t);
    const theirs = path.join(t.claudeDir, "skills", "align");
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, "SKILL.md"), "---\nname: align\n---\nsomeone else's skill\n");
    const r = await runCli(t, ["install", "--claude"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /is not Align's plugin/);
    assert.equal(fs.readFileSync(path.join(theirs, "SKILL.md"), "utf8"), "---\nname: align\n---\nsomeone else's skill\n");
  });
});

// Which server an installed `align` signs in to (LIM-2504): the hosted one by default, the dev one only when asked.
const HOSTED = "https://align-pg-draft.fly.dev";
const DEV = "http://127.0.0.1:3100";

/** A sandbox as an installed build sees it: no ALIGN_SERVER. */
function installed(extra: NodeJS.ProcessEnv = {}): TestEnv {
  const t = makeEnv(extra);
  if (!("ALIGN_SERVER" in extra)) delete t.env.ALIGN_SERVER;
  envs.push(t);
  return t;
}

const configFile = (t: TestEnv) => path.join(t.home, "config.json");

describe("server default", () => {
  test("a fresh install uses the hosted server, and does not pin it in config.json", async () => {
    const t = installed();
    const r = await runCli(t, ["config"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`server ${HOSTED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.doesNotMatch(r.stdout, /127\.0\.0\.1/);
    assert.equal("server_url" in JSON.parse(fs.readFileSync(configFile(t), "utf8")), false, "the build's default applies until a login chooses one");
  });

  test("ALIGN_DEV=1 picks the local dev server; ALIGN_SERVER still wins over it", async () => {
    const dev = await runCli(installed({ ALIGN_DEV: "1" }), ["config"]);
    assert.equal(dev.code, 0, dev.stderr);
    assert.match(dev.stdout, /server http:\/\/127\.0\.0\.1:3100/);
    const both = await runCli(installed({ ALIGN_DEV: "1", ALIGN_SERVER: "http://127.0.0.1:4999" }), ["config"]);
    assert.match(both.stdout, /server http:\/\/127\.0\.0\.1:4999/);
  });

  test("a server saved by an earlier build is kept", async () => {
    const t = installed();
    fs.mkdirSync(t.home, { recursive: true });
    fs.writeFileSync(configFile(t), JSON.stringify({ server_url: DEV }));
    const r = await runCli(t, ["config"]);
    assert.match(r.stdout, /server http:\/\/127\.0\.0\.1:3100/);
  });

  test("`align login --dev` with --server is refused before any pairing starts", async () => {
    const t = installed();
    const both = await runCli(t, ["login", "--dev", "--server", "http://127.0.0.1:4999"]);
    assert.notEqual(both.code, 0);
    assert.match(both.stderr, /--server <url> or --dev, not both/);
  });

  test("`align login` saves the server it signed in to, so later passes use it", async () => {
    const fake = new FakeServer({ accessTtl: 3600 });
    await fake.start();
    try {
      const t = installed({ ALIGN_DEVICE_POLL_SCALE_MS: "10" });
      const r = await runCli(t, ["login", "--server", fake.url, "--name", "Test Mac"]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(JSON.parse(fs.readFileSync(configFile(t), "utf8")).server_url, fake.url);
    } finally {
      await fake.stop();
    }
  });
  test("`align login` says which server it pairs with and why: --server, ALIGN_SERVER, a server saved by an earlier login", async () => {
    const fake = new FakeServer({ accessTtl: 3600 });
    await fake.start();
    try {
      const origin = new URL(fake.url).origin;
      const t = installed({ ALIGN_DEVICE_POLL_SCALE_MS: "10" });
      const flag = await runCli(t, ["login", "--server", `${fake.url}/`, "--name", "Test Mac"]);
      assert.equal(flag.code, 0, flag.stderr);
      assert.ok(flag.stdout.startsWith(`Pairing with ${origin} (from --server).\n`), flag.stdout);
      const saved = await runCli(t, ["login", "--name", "Test Mac"]);
      assert.equal(saved.code, 0, saved.stderr);
      assert.ok(saved.stdout.startsWith(`Pairing with ${origin} (saved by an earlier login).\n`), saved.stdout);
      const env = installed({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10" });
      const viaEnv = await runCli(env, ["login", "--name", "Test Mac"]);
      assert.equal(viaEnv.code, 0, viaEnv.stderr);
      assert.ok(viaEnv.stdout.startsWith(`Pairing with ${origin} (from ALIGN_SERVER).\n`), viaEnv.stdout);
    } finally {
      await fake.stop();
    }
  });
  test("`align login` says which name it sends for this computer before it sends it, and how to send another", async () => {
    const fake = new FakeServer({ accessTtl: 3600 });
    await fake.start();
    try {
      const t = installed({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10" });
      const asked = () => String(JSON.parse(fake.raw.filter((r) => r.path === "/api/v2/device/authorize").at(-1)!.text).device_name);
      const own = await runCli(t, ["login"]);
      assert.equal(own.code, 0, own.stderr);
      assert.equal(asked(), `${os.userInfo().username}'s ${os.hostname().replace(/\.local$/, "")}`);
      const line = `Name sent to Align for this computer: ${asked()} (your user name and the computer's name). To send another, run \`align login --name <name>\`.\n`;
      assert.ok(own.stdout.includes(line) && own.stdout.indexOf(line) < own.stdout.indexOf("To connect this device"), own.stdout);
      fs.writeFileSync(configFile(t), JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile(t), "utf8")), device_name: "Studio" }));
      const saved = await runCli(t, ["login"]);
      assert.equal(asked(), "Studio");
      assert.ok(saved.stdout.includes("Name sent to Align for this computer: Studio. To send another, run `align login --name <name>`.\n"), saved.stdout);
      const named = await runCli(t, ["login", "--name", "Test Mac"]);
      assert.equal(asked(), "Test Mac");
      assert.ok(named.stdout.includes("Name sent to Align for this computer: Test Mac.\n"), named.stdout);
    } finally {
      await fake.stop();
    }
  });
});
