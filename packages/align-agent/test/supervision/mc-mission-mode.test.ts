// align mission enable | disable | status, the mission-mode.json switch and its 2 s cache, and the registration
// rewrite through the unified install record. All homes, coding app settings files, adapters and runtimes in this
// file are SYNTHETIC: each test builds them in its own temporary folder, and no real service is installed or started.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectUnified, installUnified, mcpProfileStatus } from "../../src/supervision/install/unified.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { McStop, PERSON_ONLY_HINT, personOnlyText, personPresentIn, requirePersonFor } from "../../src/supervision/mc-person.ts";
import { missionCommand, type MissionWriter } from "../../src/supervision/mission-cli.ts";
import {
  clearMissionModeCache, MISSION_MODE_CACHE_MS, missionEnabled, missionModeFile, readMissionMode, setMissionMode, spawnAllowed,
} from "../../src/supervision/mission-mode.ts";
import { writeAtomic } from "../../src/supervision/install/fsx.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { MC_T0 } from "./mc-support/fixtures.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAME = "align-supervise";

interface Fixture {
  root: string;
  env: NodeJS.ProcessEnv;
  sup: string;
  files: Record<string, string>;
}

/** A synthetic machine: every coding app Align registers MCP with, plus one stdio and one HTTP custom adapter. */
async function installed(before?: (sup: string) => void): Promise<Fixture & { lines: string[] }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-")));
  const home = path.join(root, "home");
  const sup = path.join(home, ".align-local");
  const env: NodeJS.ProcessEnv = {
    HOME: home, ALIGN_HOME: sup, CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"),
    XDG_CONFIG_HOME: path.join(home, "config"), ALIGN_PORT: "4199", PATH: process.env.PATH,
  };
  const files = {
    claude: path.join(home, "claude", ".claude.json"),
    codex: path.join(home, "codex", "config.toml"),
    antigravity: path.join(home, ".gemini", "config", "mcp_config.json"),
    antigravityHooks: path.join(home, ".gemini", "config", "hooks.json"),
    cursor: path.join(home, ".cursor", "mcp.json"),
    geminiCli: path.join(home, ".gemini", "settings.json"),
    stdio: path.join(home, "stdio-adapter.json"),
    http: path.join(home, "http-adapter.json"),
    shim: path.join(sup, "unified-runtime", "adapter-mcp.js"),
    record: path.join(sup, "supervise-install.json"),
    bridge: path.join(sup, "adapter-mcp.json"),
  };
  fs.mkdirSync(path.dirname(files.claude), { recursive: true });
  fs.mkdirSync(path.dirname(files.codex), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
  fs.mkdirSync(path.dirname(files.cursor), { recursive: true });
  fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { synthetic: { type: "stdio", command: "synthetic-tool" } } }));
  fs.writeFileSync(files.codex, '[mcp_servers.synthetic]\ncommand = "synthetic-tool"\n');
  fs.writeFileSync(files.geminiCli, JSON.stringify({ theme: "synthetic" }));
  const adapters = path.join(sup, "adapters");
  fs.mkdirSync(adapters, { recursive: true, mode: 0o700 });
  fs.chmodSync(sup, 0o700);
  fs.writeFileSync(path.join(adapters, "stdio.json"), JSON.stringify({
    id: "synthetic-stdio", mcp_config: { file: "~/stdio-adapter.json", key: "servers", entry: { command: "{{node}}", args: ["{{mcp_stdio}}"] } },
  }));
  fs.writeFileSync(path.join(adapters, "http.json"), JSON.stringify({
    id: "synthetic-http", mcp_config: { file: "~/http-adapter.json", key: "mcpServers", entry: { type: "http", url: "{{mcp_url}}" } },
  }));
  fs.writeFileSync(files.http, JSON.stringify({ mcpServers: { other: { command: "synthetic-tool" } } }));
  const dist = path.join(root, "dist");
  fs.mkdirSync(path.join(dist, "supervision"), { recursive: true });
  fs.writeFileSync(path.join(dist, "cli.js"), "// synthetic runtime\n");
  fs.writeFileSync(path.join(dist, "supervision", "daemon.js"), "// synthetic runtime\n");
  before?.(sup);
  const lines = await installUnified(sup, env, dist, {
    mcp: true, start: false, guardrails: false, steering: false, wake: false, workspaceHome: path.join(home, ".align"), ingress: { proxy: false, otlp: false },
  });
  return { root, env, sup, files, lines };
}

type Bytes = Map<string, { bytes: Buffer | null; mode: number | null }>;
function bytesOf(files: Record<string, string>, extra: string[] = []): Bytes {
  const out: Bytes = new Map();
  for (const f of [...Object.values(files), ...extra]) {
    const st = fs.statSync(f, { throwIfNoEntry: false });
    out.set(f, { bytes: st ? fs.readFileSync(f) : null, mode: st ? st.mode & 0o777 : null });
  }
  return out;
}
function assertSameBytes(a: Bytes, b: Bytes): void {
  for (const [f, v] of a) {
    const w = b.get(f)!;
    assert.ok((v.bytes === null && w.bytes === null) || (!!v.bytes && !!w.bytes && v.bytes.equals(w.bytes)), `bytes of ${f}`);
    assert.equal(v.mode, w.mode, `mode of ${f}`);
  }
}

function io() {
  const o = { out: "", err: "" };
  return { o, io: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

const json = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
/** Every MCP argv Align wrote, by app. */
function argvs(fx: Fixture): Record<string, string[]> {
  const codexArgs = /^args = (.+)$/m.exec(fs.readFileSync(fx.files.codex, "utf8"));
  return {
    claude: json(fx.files.claude).mcpServers[NAME].args,
    codex: JSON.parse(codexArgs![1]),
    antigravity: json(fx.files.antigravity).mcpServers[NAME].args,
    cursor: json(fx.files.cursor).mcpServers[NAME].args,
    geminiCli: json(fx.files.geminiCli).mcpServers[NAME].args,
  };
}
const profileBeforeHome = (args: string[]) => {
  const at = args.indexOf("--home");
  return at >= 2 && args[at - 2] === "--profile" && args[at - 1] === "mission" && at === args.length - 2;
};

test("enable is refused without a person: exit 1, the person-only text, and no file changes", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const before = bytesOf(fx.files, [missionModeFile(fx.sup)]);
  await assert.rejects(missionCommand(["enable"], fx.env, { personPresent: false }), (err: unknown) => {
    assert.ok(err instanceof McStop);
    assert.equal(err.message, "align mission enable can only be run by a person in their own terminal.");
    assert.equal(err.hint, "Run this command yourself in a terminal; an agent can't run it.");
    assert.equal(err.code, 1);
    return true;
  });
  // Through the registry, as `align mission enable` runs it: an agent shell marker and no terminal.
  const { o, io: sink } = io();
  assert.equal(await mcCommand("mission", ["enable"], { ...fx.env, CLAUDECODE: "1" }, sink), 1);
  assert.equal(o.err, "align: align mission enable can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assert.equal(o.out, "");
  assertSameBytes(before, bytesOf(fx.files, [missionModeFile(fx.sup)]));
  assert.equal(fs.existsSync(missionModeFile(fx.sup)), false);
  assertNoShimRun();
});

test("person helper: the v3 wording, the override, and the agent markers", () => {
  assert.equal(personOnlyText("align mission enable"), "align mission enable can only be run by a person in their own terminal.");
  assert.equal(PERSON_ONLY_HINT, "Run this command yourself in a terminal; an agent can't run it.");
  assert.equal(personPresentIn({}, true), true);
  assert.equal(personPresentIn({ CLAUDECODE: "1" }, false), false);
  // The test process writes to a pipe, so without an override nobody counts as a person here.
  assert.equal(personPresentIn({}), false);
  assert.doesNotThrow(() => requirePersonFor("align mission enable", { CODEX_THREAD_ID: "synthetic" }, true));
  assert.throws(() => requirePersonFor("align mission enable", {}), McStop);
});

test("enable writes the switch and rewrites every MCP registration to the mission profile; disable restores the exact bytes", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const codexBefore = fs.readFileSync(fx.files.codex, "utf8");
  assert.doesNotMatch(codexBefore, /enabled_tools/);
  for (const [app, args] of Object.entries(argvs(fx))) assert.equal(args.includes("--profile"), false, `${app} starts on the default profile`);
  const installedBytes = bytesOf(fx.files, [missionModeFile(fx.sup)]);

  const { o, io: sink } = io();
  assert.equal(await missionCommand(["enable"], fx.env, { personPresent: true, now: () => MC_T0, io: sink }), 0, o.err);
  assert.match(o.out, /^Mission mode is on\.\nSwitched 7 MCP registrations to the mission tools: claude, codex, antigravity MCP, cursor MCP, gemini-cli MCP, synthetic-http, synthetic-stdio\./);
  assert.match(o.out, /Restart open coding sessions/);

  // The switch file: 0600 and exactly the B6 shape.
  const sw = missionModeFile(fx.sup);
  assert.equal(fs.statSync(sw).mode & 0o777, 0o600);
  assert.deepEqual(json(sw), { v: 1, enabled: true, allow_spawn: false, proof_id: null, changed_at: MC_T0 });
  assert.deepEqual(readMissionMode(fx.sup), { v: 1, enabled: true, allow_spawn: false, proof_id: null, changed_at: MC_T0 });

  // Every argv has --profile mission right before --home (which stays last), the Codex args line included.
  for (const [app, args] of Object.entries(argvs(fx))) assert.ok(profileBeforeHome(args), `${app}: ${JSON.stringify(args)}`);
  const codexAfter = fs.readFileSync(fx.files.codex, "utf8");
  assert.match(codexAfter, /^args = \[.*"--profile","mission","--home",".*"\]$/m);
  assert.doesNotMatch(codexAfter, /enabled_tools/);
  assert.ok(codexAfter.startsWith('[mcp_servers.synthetic]\ncommand = "synthetic-tool"\n'), "the person's own Codex settings are kept");
  // The HTTP adapter asks the bridge for the mission profile; the stdio adapter's shim passes it to runStdio.
  const httpUrl = json(fx.files.http).mcpServers[NAME].url as string;
  assert.match(httpUrl, /^http:\/\/127\.0\.0\.1:4199\/[0-9a-f]{64}\/mcp\?profile=mission$/);
  assert.equal(fs.statSync(fx.files.http).mode & 0o777, 0o600, "the HTTP adapter file stays private");
  assert.ok(installedBytes.get(fx.files.stdio)!.bytes!.equals(fs.readFileSync(fx.files.stdio)), "a stdio adapter's entry stays as installed");
  assert.match(fs.readFileSync(fx.files.shim, "utf8"), /await runStdio\(".*", false, process\.cwd\(\), undefined, "mission"\);\n$/);
  assert.equal(fs.statSync(fx.files.shim).mode & 0o777, 0o700);
  assert.equal(json(fx.files.record).mcpProfile, "mission");
  // Untouched: Antigravity hooks, the bridge settings, and the other entries in each file.
  assert.ok(installedBytes.get(fx.files.antigravityHooks)!.bytes!.equals(fs.readFileSync(fx.files.antigravityHooks)));
  assert.ok(installedBytes.get(fx.files.bridge)!.bytes!.equals(fs.readFileSync(fx.files.bridge)));
  assert.deepEqual(json(fx.files.claude).mcpServers.synthetic, { type: "stdio", command: "synthetic-tool" });

  // align supervise doctor's inspection sees no drift for the mission shape.
  const checks = inspectUnified(fx.sup, fx.env)!;
  assert.deepEqual(checks.filter((c) => !c.present), [], JSON.stringify(checks));
  assert.ok(mcpProfileStatus(fx.sup, fx.env).registrations.every((r) => r.profile === "mission"));
  const st = io();
  assert.equal(await missionCommand(["status"], fx.env, { io: st.io }), 0);
  assert.match(st.o.out, /^Mission mode: on, since 2026-11-20 10:00 UTC\./);
  assert.match(st.o.out, /claude\s+mission tools/);
  assert.doesNotMatch(st.o.out, /default tools|do not match/);

  // enable again changes nothing.
  const again = io();
  assert.equal(await missionCommand(["enable"], fx.env, { personPresent: true, now: () => MC_T0 + 1, io: again.io }), 0);
  assert.match(again.o.out, /^Mission mode is already on\./);
  assert.equal(json(sw).changed_at, MC_T0);

  // disable (no person needed) puts every registration back byte for byte.
  const off = io();
  assert.equal(await missionCommand(["disable"], fx.env, { personPresent: false, now: () => MC_T0 + 60_000, io: off.io }), 0, off.o.err);
  assert.match(off.o.out, /^Mission mode is off\.\nSwitched 7 MCP registrations to the default tools/);
  const now = bytesOf(fx.files);
  for (const f of Object.values(fx.files)) {
    assert.ok(installedBytes.get(f)!.bytes!.equals(now.get(f)!.bytes!), `${f} is back to its installed bytes`);
    assert.equal(installedBytes.get(f)!.mode, now.get(f)!.mode, `${f} keeps its mode`);
  }
  assert.deepEqual(json(sw), { v: 1, enabled: false, allow_spawn: false, proof_id: null, changed_at: MC_T0 + 60_000 });
  assert.deepEqual(inspectUnified(fx.sup, fx.env)!.filter((c) => !c.present), []);
  assertNoShimRun();
});

test("a failed write rolls back every registration and the switch file, then exits 1", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const sw = missionModeFile(fx.sup);
  const before = bytesOf(fx.files, [sw]);
  let calls = 0;
  const failThird: MissionWriter = (file, data, mode) => {
    if (++calls === 3) throw new Error("synthetic disk full");
    writeAtomic(file, data, mode ?? 0o600, mode === undefined);
  };
  const r = io();
  assert.equal(await missionCommand(["enable"], fx.env, { personPresent: true, now: () => MC_T0, write: failThird, io: r.io }), 1);
  assert.equal(calls, 3, "the switch and one registration were written before the failure");
  assert.match(r.o.err, /^align: Mission mode was not changed\. A write failed: synthetic disk full\. Every file Align changed is back as it was\.\n$/);
  assertSameBytes(before, bytesOf(fx.files, [sw]));
  assert.equal(fs.existsSync(sw), false, "the switch file did not exist before, so it is removed");
  assert.equal(missionEnabled(fx.sup, MC_T0 + 10 * MISSION_MODE_CACHE_MS), false);

  // The other direction: from mission mode on, a failed disable leaves everything on.
  assert.equal(await missionCommand(["enable"], fx.env, { personPresent: true, now: () => MC_T0, io: io().io }), 0);
  const on = bytesOf(fx.files, [sw]);
  calls = 0;
  const failSecond: MissionWriter = (file, data, mode) => {
    if (++calls === 2) throw new Error("synthetic read-only folder");
    writeAtomic(file, data, mode ?? 0o600, mode === undefined);
  };
  const d = io();
  assert.equal(await missionCommand(["disable"], fx.env, { write: failSecond, io: d.io }), 1);
  assert.match(d.o.err, /synthetic read-only folder\. Every file Align changed is back as it was\./);
  assertSameBytes(on, bytesOf(fx.files, [sw]));
  assert.equal(readMissionMode(fx.sup)?.enabled, true);
  assertNoShimRun();
});

test("a registration changed after install stops the switch before anything is written", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const doc = json(fx.files.cursor);
  doc.mcpServers[NAME].args.push("--synthetic-extra");
  fs.writeFileSync(fx.files.cursor, JSON.stringify(doc));
  const sw = missionModeFile(fx.sup);
  const before = bytesOf(fx.files, [sw]);
  const r = io();
  assert.equal(await missionCommand(["enable"], fx.env, { personPresent: true, io: r.io }), 1);
  assert.match(r.o.err, /^align: Mission mode was not changed\. The cursor MCP registration in .*mcp\.json is not the one Align installed/);
  assertSameBytes(before, bytesOf(fx.files, [sw]));
  const status = mcpProfileStatus(fx.sup, fx.env).registrations.find((x) => x.name === "cursor MCP");
  assert.equal(status?.profile, "changed");
  // A registration the person removed is reported and skipped, not an error.
  fs.writeFileSync(fx.files.cursor, JSON.stringify({ mcpServers: {} }));
  const ok = io();
  assert.equal(await missionCommand(["enable"], fx.env, { personPresent: true, io: ok.io }), 0, ok.o.err);
  assert.match(ok.o.out, /Not registered any more, left as is: cursor MCP\./);
  assert.ok(profileBeforeHome(json(fx.files.claude).mcpServers[NAME].args));

  // A registration file that is not valid JSON: the parser's message has no closing period, so Align adds one before
  // its own next sentence.
  fs.writeFileSync(fx.files.cursor, "{ synthetic broken json");
  const broken = io();
  assert.equal(await missionCommand(["disable"], fx.env, { io: broken.io }), 1);
  assert.match(broken.o.err, /^align: Mission mode was not changed\. Could not read the cursor MCP registration in .*mcp\.json: [^\n]*[^.]\. align supervise doctor shows every registration\.\n$/);
  assert.doesNotMatch(broken.o.err, /\.\. /);
});

test("without an install, enable and disable only write the switch; status says so", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const env = { HOME: path.join(root, "home"), ALIGN_HOME: sup };
  const off = io();
  assert.equal(await missionCommand(["disable"], env, { io: off.io }), 0);
  assert.equal(off.o.out, "Mission mode is already off.\n");
  assert.equal(fs.existsSync(sup), false, "disabling what is off writes nothing");
  const on = io();
  assert.equal(await missionCommand(["enable"], env, { personPresent: true, now: () => MC_T0, io: on.io }), 0);
  assert.match(on.o.out, /^Mission mode is on\.\nNo Align background service install was found/);
  assert.equal(fs.statSync(sup).mode & 0o777, 0o700);
  const st = io();
  assert.equal(await missionCommand(["status"], env, { io: st.io }), 0);
  assert.match(st.o.out, /^Mission mode: on, since 2026-11-20 10:00 UTC\.\nNo Align background service install was found/);
});

test("usage: later subcommands, extra words and unknown options exit 2", async () => {
  const env = { ALIGN_HOME: path.join(os.tmpdir(), "align-mc-mission-never-created") };
  for (const argv of [
    [], ["archive"], ["show"], ["show", "--json"], ["list", "--bogus"], ["list", "extra"], ["list", "--all", "--all"], ["archive", "ms_0000000000000000", "--json"],
    ["pass"], ["failover"], ["enable", "--allow-spawn"], ["status", "--json"], ["bogus"],
  ]) {
    const r = io();
    assert.equal(await missionCommand(argv, env, { personPresent: true, io: r.io }), 2, argv.join(" "));
    assert.match(r.o.err, /usage: align mission enable \| disable \| status/);
  }
  // list, show and archive arrived in PR 2: with no ledger, list has nothing to show, and show and archive name no
  // mission. None of them creates the supervision home.
  const list = io();
  assert.equal(await missionCommand(["list"], env, { io: list.io }), 0);
  assert.match(list.o.out, /^No missions with activity in the last 7 days\./);
  for (const argv of [["show", "ms_0000000000000000"], ["archive", "ms_0000000000000000"], ["show", "not-an-id"]]) {
    const r = io();
    assert.equal(await missionCommand(argv, env, { io: r.io }), 2, argv.join(" "));
    assert.equal(r.o.err, "No mission with that id. Run align mission list.\n");
  }
  const h = io();
  assert.equal(await missionCommand(["--help"], env, { io: h.io }), 0);
  assert.match(h.o.out, /^usage: align mission/);
  assert.equal(fs.existsSync(env.ALIGN_HOME), false);
});

test("missionEnabled reads the switch at most every 2 s per home; clearMissionModeCache resets it", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  clearMissionModeCache();
  const t0 = MC_T0;
  assert.equal(missionEnabled(home, t0), false, "no file: off");
  setMissionMode(home, true, t0);
  assert.equal(missionEnabled(home, t0), true, "setMissionMode drops this home's cache entry");
  assert.equal(spawnAllowed(home, t0), false, "spawning needs its own opt-in");
  // Another process turns it off: this one keeps the cached value for 2 s, then reads the file again.
  fs.writeFileSync(missionModeFile(home), JSON.stringify({ v: 1, enabled: false, allow_spawn: false, proof_id: null, changed_at: t0 + 1 }), { mode: 0o600 });
  assert.equal(missionEnabled(home, t0 + 1), true);
  assert.equal(missionEnabled(home, t0 + MISSION_MODE_CACHE_MS - 1), true);
  assert.equal(missionEnabled(home, t0 + MISSION_MODE_CACHE_MS), false);
  fs.writeFileSync(missionModeFile(home), JSON.stringify({ v: 1, enabled: true, allow_spawn: true, proof_id: null, changed_at: t0 + 2 }), { mode: 0o600 });
  assert.equal(missionEnabled(home, t0 + MISSION_MODE_CACHE_MS + 1), false, "still cached");
  clearMissionModeCache();
  assert.equal(missionEnabled(home, t0 + MISSION_MODE_CACHE_MS + 1), true);
  assert.equal(spawnAllowed(home, t0 + MISSION_MODE_CACHE_MS + 1), true);
  // A clock that went backwards reads again.
  fs.writeFileSync(missionModeFile(home), JSON.stringify({ v: 1, enabled: false, allow_spawn: false, proof_id: null, changed_at: t0 + 3 }), { mode: 0o600 });
  assert.equal(missionEnabled(home, t0), false);

  // Invalid files mean off: wrong version, bad types, a malformed proof id, a file others can write, a symlink.
  const bad = [
    { v: 2, enabled: true, allow_spawn: false, proof_id: null, changed_at: 1 },
    { v: 1, enabled: "yes", allow_spawn: false, proof_id: null, changed_at: 1 },
    { v: 1, enabled: true, allow_spawn: false, proof_id: "not-a-proof", changed_at: 1 },
    { v: 1, enabled: true, allow_spawn: false, proof_id: null, changed_at: -1 },
  ];
  for (const doc of bad) {
    fs.writeFileSync(missionModeFile(home), JSON.stringify(doc), { mode: 0o600 });
    assert.equal(readMissionMode(home), null, JSON.stringify(doc));
  }
  fs.writeFileSync(missionModeFile(home), "{not json", { mode: 0o600 });
  assert.equal(readMissionMode(home), null);
  fs.writeFileSync(missionModeFile(home), JSON.stringify({ v: 1, enabled: true, allow_spawn: false, proof_id: "hc_0123456789abcdef", changed_at: 5 }), { mode: 0o600 });
  assert.equal(readMissionMode(home)?.proof_id, "hc_0123456789abcdef");
  if (process.platform !== "win32") {
    fs.chmodSync(missionModeFile(home), 0o644);
    assert.equal(readMissionMode(home), null, "group or other bits: off");
    const real = path.join(home, "elsewhere.json");
    fs.writeFileSync(real, JSON.stringify({ v: 1, enabled: true, allow_spawn: false, proof_id: null, changed_at: 1 }), { mode: 0o600 });
    fs.rmSync(missionModeFile(home));
    fs.symlinkSync(real, missionModeFile(home));
    assert.equal(readMissionMode(home), null, "a symlink: off");
  }
  clearMissionModeCache();
});

test("an install made while the mission mode switch is on writes the default tools and says how to switch them; doctor says so too", async (t) => {
  // The switch is left on from an earlier install (or was set before any install). The new install does not read it as
  // permission: it writes the default tools, because only align mission enable, run by a person, turns them on.
  const fx = await installed((sup) => setMissionMode(sup, true, MC_T0));
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  assert.equal(readMissionMode(fx.sup)?.enabled, true);
  for (const [app, args] of Object.entries(argvs(fx))) assert.ok(!args.includes("--profile"), `${app}: ${args.join(" ")}`);
  const hint = "Mission mode is on, but this install registered the default tools. Run align mission enable in your own terminal to switch the registrations to the mission tools.";
  assert.ok(fx.lines.includes(hint), fx.lines.join("\n"));
  const { doctor } = await import("../../src/supervision/install/doctor.ts");
  const checks = await doctor({ env: fx.env, socketPath: path.join(fx.root, "no-such.sock") });
  const warn = checks.find((c) => c.name === "mission mode");
  assert.ok(warn, JSON.stringify(checks));
  assert.equal(warn.level, "warn");
  assert.match(warn.detail, /^mission mode is on, but claude, codex, .* offer the default tools; run align mission enable to switch them$/);
  // Status names the same mismatch.
  const s = io();
  assert.equal(await missionCommand(["status"], fx.env, { io: s.io }), 0);
  assert.match(s.o.out, /do not match mission mode\. Run align mission enable again to switch them\./);
  // With the switch off, neither the install nor doctor says anything about mission mode.
  const plain = await installed();
  t.after(() => fs.rmSync(plain.root, { recursive: true, force: true }));
  assert.ok(!plain.lines.some((l) => l.includes("Mission mode")), plain.lines.join("\n"));
  const quiet = await doctor({ env: plain.env, socketPath: path.join(plain.root, "no-such.sock") });
  assert.equal(quiet.find((c) => c.name === "mission mode"), undefined);
  clearMissionModeCache();
});

test("readMissionMode by platform: POSIX checks mode bits and the owner, win32 only the type and size (fakes, any host)", { skip: process.platform === "win32" ? "builds POSIX mode bits and symlinks on disk" : false }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-"));
  const on = { v: 1, enabled: true, allow_spawn: false, proof_id: null, changed_at: 7 };
  const uid = process.getuid!();
  try {
    // A file others may read or write: off on darwin and linux, read on win32 (no POSIX mode bits there).
    fs.writeFileSync(missionModeFile(home), JSON.stringify(on), { mode: 0o644 });
    fs.chmodSync(missionModeFile(home), 0o644);
    for (const platform of ["darwin", "linux"]) assert.equal(readMissionMode(home, { platform }), null, platform);
    assert.deepEqual(readMissionMode(home, { platform: "win32" }), on);
    // Owned by someone else: off on darwin and linux, read on win32 (st.uid is 0 there for every file).
    fs.chmodSync(missionModeFile(home), 0o600);
    assert.deepEqual(readMissionMode(home, { platform: "linux", uid }), on);
    assert.equal(readMissionMode(home, { platform: "linux", uid: uid + 1 }), null, "another owner");
    assert.equal(readMissionMode(home, { platform: "darwin", uid: uid + 1 }), null, "another owner");
    assert.deepEqual(readMissionMode(home, { platform: "win32", uid: uid + 1 }), on);
    assert.deepEqual(readMissionMode(home, { platform: "linux", uid: null }), on, "null skips the owner check");
    // win32 still refuses what is not a regular file of at most 4 KiB.
    const real = path.join(home, "elsewhere.json");
    fs.writeFileSync(real, JSON.stringify(on), { mode: 0o600 });
    fs.rmSync(missionModeFile(home));
    fs.symlinkSync(real, missionModeFile(home));
    assert.equal(readMissionMode(home, { platform: "win32" }), null, "a symlink is off on win32 too");
    fs.rmSync(missionModeFile(home));
    fs.writeFileSync(missionModeFile(home), JSON.stringify({ ...on, pad: "x".repeat(5000) }), { mode: 0o600 });
    assert.equal(readMissionMode(home, { platform: "win32" }), null, "an oversized file is off on win32 too");
    // missionEnabled and spawnAllowed pass the platform through and cache per platform.
    fs.writeFileSync(missionModeFile(home), JSON.stringify(on), { mode: 0o644 });
    fs.chmodSync(missionModeFile(home), 0o644);
    clearMissionModeCache();
    assert.equal(missionEnabled(home, MC_T0, { platform: "win32" }), true);
    assert.equal(missionEnabled(home, MC_T0, { platform: "linux" }), false);
    assert.equal(spawnAllowed(home, MC_T0, { platform: "win32" }), false, "allow_spawn is false");
  } finally {
    clearMissionModeCache();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("routed: node src/cli.ts mission status reads the supervision home and never creates the workspace home", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const sup = path.join(home, ".align-local");
  fs.mkdirSync(home, { recursive: true });
  setMissionMode(sup, true, MC_T0);
  const env = mcChildEnv({ ...process.env, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const r = spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), "mission", "status"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Mission mode: on, since 2026-11-20 10:00 UTC\./);
  assert.match(r.stdout, /No Align background service install was found/);
  assert.equal(fs.existsSync(path.join(home, ".align")), false);
  const refused = spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), "mission", "enable"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, "align: align mission enable can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assertNoShimRun();
});

test("mcCommand: the registry names the five commands and an unknown name exits 2 without loading any", async () => {
  const { MC_COMMANDS } = await import("../../src/supervision/mc-cli.ts");
  assert.deepEqual([...MC_COMMANDS].sort(), ["audit", "clean", "focus", "handoff", "mission"]);
  const r = io();
  assert.equal(await mcCommand("sent", [], {}, r.io), 2);
  assert.equal(r.o.err, 'align: unknown command "sent"\n');
});
