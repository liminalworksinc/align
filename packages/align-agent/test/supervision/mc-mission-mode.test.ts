// align mission enable | disable | status, the mission-mode.json switch and its 2 s cache, and the registration
// rewrite through the unified install record; from PR 3 (task 15a) enable needs the person's signed confirmation and
// align-d reads a switch whose proof does not verify as off. All homes, coding app settings files, adapters, runtimes
// and keys in this file are SYNTHETIC: each test builds them in its own temporary folder, approvals come from the shared
// fake approval port or the software key test double, and no real service is installed or started.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, openDbReadOnly } from "../../src/supervision/db/open.ts";
import { pruneMissionControl } from "../../src/supervision/engine/compactor.ts";
import { bindConfirmation, recordConfirmation, relaxWhat, REVOKED_PREFIX, v3ApprovalPort, v3ProofVerifier, windowsOverrideText, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { missionModeCheck, startLockWatch } from "../../src/supervision/engine/lock-watch.ts";
import { inspectUnified, installedServiceWake, installUnified, mcpProfileStatus } from "../../src/supervision/install/unified.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { McStop, PERSON_ONLY_HINT, personOnlyText, personPresentIn, requirePersonFor } from "../../src/supervision/mc-person.ts";
import { missionCommand, type MissionWriter } from "../../src/supervision/mission-cli.ts";
import {
  clearMissionModeCache, MISSION_CONFIRM_TEXT, MISSION_ENABLE_COMMAND, MISSION_MODE_CACHE_MS, missionEnableSha256, missionEnableTarget, missionEnabled, missionModeFile,
  readMissionMode, setMissionMode, setMissionModeCheck, spawnAllowed,
} from "../../src/supervision/mission-mode.ts";
import { writeAtomic } from "../../src/supervision/install/fsx.ts";
import { SPAWN_NEEDS_PUSH_TEXT } from "../../src/supervision/engine/dispatch.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, type FakeApprovalPort } from "./mc-support/fixtures.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAME = "align-supervise";
const DAY = 86_400_000;
const HC = /^hc_[0-9a-f]{16}$/;

/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

/** The person at the terminal who approves every window (the shared fake port and verifier: no key is read). */
function person(now?: () => number): { port: FakeApprovalPort; deps: { personPresent: true; approvalPort: FakeApprovalPort; verifier: ReturnType<typeof fakeVerifier> } } {
  const port = fakeApprovalPort({ now: now ?? Date.now });
  return { port, deps: { personPresent: true, approvalPort: port, verifier: fakeVerifier() } };
}

/** The confirmation row the switch names. */
function enableRow(sup: string, id: string) {
  const db = openDbReadOnly(path.join(sup, "align.db"))!;
  try {
    const r = db.prepare("SELECT kind, what, actor, bound_to FROM human_confirmations WHERE confirmation_id = ?").get(id);
    return r ? { ...r } : null;
  } finally {
    db.close();
  }
}

interface Fixture {
  root: string;
  env: NodeJS.ProcessEnv;
  sup: string;
  files: Record<string, string>;
}

/** A synthetic machine: every coding app Align registers MCP with, plus one stdio and one HTTP custom adapter. */
async function installed(before?: (sup: string) => void, o: { wake?: boolean; missionControl?: boolean } = {}): Promise<Fixture & { lines: string[] }> {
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
    mcp: true, start: false, guardrails: false, steering: false, wake: o.wake === true, workspaceHome: path.join(home, ".align"), ingress: { proxy: false, otlp: false },
    ...(o.missionControl === undefined ? {} : { missionControl: o.missionControl }),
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

test("enable on Windows (no approval key there yet): refused with text about the command, not about locks, before the ledger is opened", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const sw = missionModeFile(fx.sup);
  const ledger = path.join(fx.sup, "align.db");
  const hadLedger = fs.existsSync(ledger);
  const before = bytesOf(fx.files, [sw]);
  const port = fakeApprovalPort({ platform: "win32" });
  await assert.rejects(asTerminal(() => missionCommand(["enable"], fx.env, { personPresent: true, approvalPort: port, verifier: fakeVerifier(), io: io().io })), (err: unknown) => {
    assert.ok(err instanceof McStop);
    assert.equal(err.message, windowsOverrideText("align mission enable"));
    assert.equal(err.message, "align mission enable needs the person's approval key, and Align has none for Windows yet, so it cannot be run on Windows.");
    assert.doesNotMatch(err.message, /lock|--ttl/);
    assert.equal(err.code, 1);
    return true;
  });
  assert.equal(port.requests.length, 0, "no window");
  assertSameBytes(before, bytesOf(fx.files, [sw]));
  assert.equal(fs.existsSync(ledger), hadLedger, "the ledger is not created for a refused command");
});

test("enable needs the person's signed confirmation: a refused or failed window changes nothing", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const sw = missionModeFile(fx.sup);
  const before = bytesOf(fx.files, [sw]);
  for (const [refuse, hint] of [
    ["cancelled", "The approval was cancelled, so nothing changed."],
    ["not_enrolled", "No approval key is set up on this Mac. Run the command yourself in a terminal at the Mac's own desktop, not over SSH; the first time, Align sets up the key and asks for your password or Touch ID."],
  ] as const) {
    const port = fakeApprovalPort({ refuse });
    const r = io();
    await assert.rejects(asTerminal(() => missionCommand(["enable"], fx.env, { personPresent: true, approvalPort: port, verifier: fakeVerifier(), io: r.io })), (err: unknown) => {
      assert.ok(err instanceof McStop);
      assert.equal(err.message, "align mission enable needs your approval key. Run it yourself in a terminal; you will be asked to confirm with Touch ID or your approval key.");
      assert.equal(err.hint, hint);
      assert.equal(err.code, 1);
      return true;
    });
    assert.equal(port.requests.length, 1, refuse);
    assertSameBytes(before, bytesOf(fx.files, [sw]));
    assert.equal(fs.existsSync(sw), false);
  }
  // A window answered for another device than the verifier knows: the proof does not verify, nothing is written.
  const wrongKey = fakeApprovalPort({ deviceId: "dev_synthetic_other" });
  await assert.rejects(asTerminal(() => missionCommand(["enable"], fx.env, { personPresent: true, approvalPort: wrongKey, verifier: fakeVerifier(), io: io().io })), McStop);
  assertSameBytes(before, bytesOf(fx.files, [sw]));
  // A switch left on from before PR 3 (no proof): enable asks again and writes the new id, even with nothing to switch.
  setMissionMode(fx.sup, true, MC_T0);
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...person(() => MC_T0).deps, now: () => MC_T0, io: io().io })), 0);
  assert.match(readMissionMode(fx.sup)?.proof_id ?? "", HC);
  const key = person(() => MC_T0 + 1);
  const again = io();
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...key.deps, now: () => MC_T0 + 1, io: again.io })), 0);
  assert.match(again.o.out, /^Mission mode is already on\./);
  assert.equal(key.port.requests.length, 0, "a switch whose proof verifies is not asked again");
  assertNoShimRun();
});

test("inside align-d a switch whose proof does not verify reads as off, with one line per switch state; a real enable reads as on", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const env: NodeJS.ProcessEnv = { HOME: path.join(root, "home"), ALIGN_HOME: sup };
  const now = () => MC_T0;
  // The person enables it through the real approval path, with the software key test double as the key.
  const helper = softwareHelper(now);
  const port = v3ApprovalPort(env, { helper, now, platform: "darwin", io: { err: () => {} } });
  const out = io();
  assert.equal(await asTerminal(() => missionCommand(["enable"], env, { personPresent: true, approvalPort: port, now, io: out.io })), 0, out.o.err);
  const proof = readMissionMode(sup)!.proof_id!;
  assert.match(proof, HC);
  assert.equal(helper.calls.length, 1, "one approval window after the key was set up");

  // align-d: its ledger connection, the lock watch's pinned verifier, and the check registered for this home.
  const db = openDb(path.join(sup, "align.db"));
  const base = v3ProofVerifier(sup, { now });
  const watch = startLockWatch({ db, home: sup, base, intervalMs: null, now, log: () => {} });
  const lines: string[] = [];
  setMissionModeCheck(sup, missionModeCheck(db, sup, watch.verifier, (l) => void lines.push(l)));
  try {
    clearMissionModeCache();
    assert.equal(missionEnabled(sup, MC_T0), true);
    assert.deepEqual(lines, []);
    const line = `Align: mission mode is switched on, but the switch has no approval that verifies, so Align treats it as off. ${MISSION_CONFIRM_TEXT}`;
    // Another program writes the switch on with an id that names nothing: off, and one line.
    setMissionMode(sup, true, MC_T0 + 1, undefined, "hc_0000000000000000");
    assert.equal(missionEnabled(sup, MC_T0 + 1), false);
    clearMissionModeCache();
    assert.equal(missionEnabled(sup, MC_T0 + 2), false);
    assert.equal(spawnAllowed(sup, MC_T0 + 2), false);
    assert.deepEqual(lines, [line], "once per switch state");
    // A switch from before PR 3 (no proof): off, and the line for that state.
    setMissionMode(sup, true, MC_T0 + 3);
    assert.equal(missionEnabled(sup, MC_T0 + 3), false);
    assert.equal(lines.length, 2);
    // The real proof, but the switch also turns on spawning, which the person did not approve: off.
    fs.writeFileSync(missionModeFile(sup), JSON.stringify({ v: 1, enabled: true, allow_spawn: true, proof_id: proof, changed_at: MC_T0 + 4 }), { mode: 0o600 });
    clearMissionModeCache();
    assert.equal(missionEnabled(sup, MC_T0 + 4), false);
    // A real confirmation for another change (a Mission Pass the person signed) named by the switch: off.
    const passReq: RelaxRequest = { kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: MC_T0 + 3_600_000 }), statement: "Let agents work on relay-refactor without asking?" };
    const passAnswer = await port.confirm(passReq);
    assert.ok(!("refused" in passAnswer));
    const passHc = recordConfirmation(db, passReq, passAnswer, "human_cli", null, watch.verifier, MC_T0);
    setMissionMode(sup, true, MC_T0 + 5, undefined, passHc);
    assert.equal(missionEnabled(sup, MC_T0 + 5), false);
    // The switch the person's enable wrote: on again.
    setMissionMode(sup, true, MC_T0 + 6, undefined, proof);
    assert.equal(missionEnabled(sup, MC_T0 + 6), true);
    assert.equal(lines.length, 4);
    // Outside align-d (no check registered, as in the CLI) the file is read as written.
    setMissionModeCheck(sup, null);
    setMissionMode(sup, true, MC_T0 + 7, undefined, "hc_0000000000000000");
    assert.equal(missionEnabled(sup, MC_T0 + 7), true);
  } finally {
    setMissionModeCheck(sup, null);
    clearMissionModeCache();
    watch.stop();
    base.close();
    db.close();
  }
});

test("disable retires the enable proof: the switch written back on with the old proof id reads as off, in align-d and the CLI", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const env: NodeJS.ProcessEnv = { HOME: path.join(root, "home"), ALIGN_HOME: sup };
  let clock = MC_T0;
  const now = () => clock;
  const helper = softwareHelper(now);
  const port = v3ApprovalPort(env, { helper, now, platform: "darwin", io: { err: () => {} } });
  const enable = async () => {
    const out = io();
    assert.equal(await asTerminal(() => missionCommand(["enable"], env, { personPresent: true, approvalPort: port, now, io: out.io })), 0, out.o.err);
    return out;
  };
  await enable();
  const first = readMissionMode(sup)!.proof_id!;
  const target = `${MISSION_ENABLE_COMMAND}:${missionEnableTarget(sup)}`;
  const db = openDb(path.join(sup, "align.db"));
  const base = v3ProofVerifier(sup, { now });
  const watch = startLockWatch({ db, home: sup, base, intervalMs: null, now, log: () => {} });
  setMissionModeCheck(sup, missionModeCheck(db, sup, watch.verifier, () => {}));
  const replay = (id: string, at: number) => {
    // Another program (an agent's script) writes the switch on again, at 0600, with a proof id the ledger once held.
    fs.writeFileSync(missionModeFile(sup), JSON.stringify({ v: 1, enabled: true, allow_spawn: false, proof_id: id, changed_at: at }), { mode: 0o600 });
    clearMissionModeCache();
  };
  try {
    clearMissionModeCache();
    assert.equal(missionEnabled(sup, clock), true);
    // The person disables it: the proof's binding is revoked.
    clock += 60_000;
    const off = io();
    assert.equal(await missionCommand(["disable"], env, { personPresent: false, now, io: off.io }), 0, off.o.err);
    assert.equal(enableRow(sup, first)?.bound_to, `${REVOKED_PREFIX}${target}`);
    clearMissionModeCache();
    assert.equal(missionEnabled(sup, clock), false);
    clock += 60_000;
    replay(first, clock);
    assert.equal(missionEnabled(sup, clock), false, "a revoked enable proof does not turn mission mode on");
    // The CLI does not take the replayed switch as on either: enable opens a new window.
    const calls = helper.calls.length;
    await enable();
    assert.equal(helper.calls.length, calls + 1);
    const second = readMissionMode(sup)!.proof_id!;
    assert.notEqual(second, first);
    clearMissionModeCache();
    assert.equal(missionEnabled(sup, clock), true);
    // Rewriting the binding back by hand does not help while a later enable holds it, even with the old proof's plain
    // time columns moved past the later one (the newest is chosen by the decision time signed inside the proof).
    db.prepare("UPDATE human_confirmations SET bound_to = ? WHERE confirmation_id = ?").run(target, first);
    db.prepare("UPDATE human_confirmations SET decided_at = ?, created_at = ?, bound_at = ? WHERE confirmation_id = ?").run(clock + 120_000, clock + 120_000, clock + 120_000, first);
    clock += 60_000;
    replay(first, clock);
    assert.equal(missionEnabled(sup, clock), false, "a superseded enable proof does not turn mission mode on");
    replay(second, clock + 1);
    assert.equal(missionEnabled(sup, clock + 1), true);

    // The person disables again, and the watch sees it. Another program then writes the newest proof's binding back,
    // or copies that proof under a new id with later times: neither turns mission mode on, and the watch marks both
    // revoked again.
    clock += 60_000;
    const off2 = io();
    assert.equal(await missionCommand(["disable"], env, { personPresent: false, now, io: off2.io }), 0, off2.o.err);
    watch.reconcile();
    const other = new DatabaseSync(path.join(sup, "align.db"));
    try {
      other.prepare("UPDATE human_confirmations SET bound_to = ? WHERE confirmation_id = ?").run(target, second);
      clock += 60_000;
      replay(second, clock);
      assert.equal(missionEnabled(sup, clock), false, "an enable proof written back from revoked does not turn mission mode on");
      const copy = "hc_00000000c0b1e0ab";
      other.prepare(
        `INSERT INTO human_confirmations (confirmation_id, kind, what, scope_sha256, actor, method, via, decision_payload, decision_signature, decided_at, created_at, bound_to, bound_at)
         SELECT ?, kind, what, scope_sha256, actor, method, via, decision_payload, decision_signature, ?, ?, ?, ? FROM human_confirmations WHERE confirmation_id = ?`,
      ).run(copy, clock, clock, target, clock, second);
      replay(copy, clock + 1);
      assert.equal(missionEnabled(sup, clock + 1), false, "a copy of a revoked enable proof does not turn mission mode on");
    } finally {
      other.close();
    }
    const r = watch.reconcile();
    assert.deepEqual([...r.restored].sort(), [`${REVOKED_PREFIX}hc_00000000c0b1e0ab`, `${REVOKED_PREFIX}${second}`].sort());
  } finally {
    setMissionModeCheck(sup, null);
    clearMissionModeCache();
    watch.stop();
    base.close();
    db.close();
  }
});

test("missionEnableTarget names a home under a linked folder the same before and after enable creates it", { skip: process.platform === "win32" }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "real"));
  fs.symlinkSync(path.join(root, "real"), path.join(root, "link"));
  const home = path.join(root, "link", "nested", "sup");
  const before = missionEnableTarget(home);
  assert.equal(before, path.join(root, "real", "nested", "sup"));
  fs.mkdirSync(home, { recursive: true });
  assert.equal(missionEnableTarget(home), before, "the confirmation enable records before creating the home still names it after");
  assert.equal(missionEnableTarget("relative/never/created"), path.resolve("relative/never/created"));
});

test("the 30-day confirmation prune keeps the enable proof the switch names, even a 31-day-old one; a superseded enable proof goes", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDb(path.join(root, "align.db"));
  const V = fakeVerifier();
  const now = MC_T0 + 60 * DAY;
  const target = missionEnableTarget(root);
  const confirmAt = async (at: number, command: string, sha = missionEnableSha256(false)): Promise<string> => {
    const req: RelaxRequest = { kind: "cli_override", what: relaxWhat("cli_override", { command, target, sha256: sha }), statement: "Turn on mission mode?" };
    const answer = await fakeApprovalPort({ now: () => at }).confirm(req);
    assert.ok(!("refused" in answer));
    const id = recordConfirmation(db, req, answer, "human_cli", null, V, at);
    assert.equal(bindConfirmation(db, id, `${command}:${target}`, at), true);
    return id;
  };
  try {
    const superseded = await confirmAt(now - 45 * DAY, "mission_enable");
    const live = await confirmAt(now - 31 * DAY, "mission_enable");
    const oldUninstall = await confirmAt(now - 31 * DAY - 1, "supervise_uninstall", "0".repeat(64));
    const recent = await confirmAt(now - DAY, "supervise_install_change", "1".repeat(64));
    setMissionMode(root, true, now - 31 * DAY, undefined, live);
    const r = pruneMissionControl(db, now);
    assert.equal(r.human_confirmations, 2);
    const left = (db.prepare("SELECT confirmation_id FROM human_confirmations ORDER BY created_at").all() as { confirmation_id: string }[]).map((x) => x.confirmation_id);
    assert.deepEqual(left, [live, recent]);
    assert.ok(!left.includes(superseded) && !left.includes(oldUninstall));
    // A second prune keeps the live proof again.
    assert.equal(pruneMissionControl(db, now + DAY).human_confirmations, 0);
  } finally {
    clearMissionModeCache();
    db.close();
  }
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
  const key = person(() => MC_T0);
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...key.deps, now: () => MC_T0, io: sink })), 0, o.err);
  // One window: a cli_override for mission_enable of this home, with what the switch turns on.
  assert.equal(key.port.requests.length, 1);
  const what = relaxWhat("cli_override", { command: MISSION_ENABLE_COMMAND, target: missionEnableTarget(fx.sup), sha256: missionEnableSha256(false) });
  assert.deepEqual(key.port.requests[0], {
    kind: "cli_override", what, statement: "Turn on mission mode? Your coding apps get the mission tools, so agents can steer each other's sessions and hand them tasks.",
  });
  assert.match(o.out, /^Mission mode is on\.\nSwitched 7 MCP registrations to the mission tools: claude, codex, antigravity MCP, cursor MCP, gemini-cli MCP, synthetic-http, synthetic-stdio\./);
  assert.match(o.out, /Restart open coding sessions/);

  // The switch file: 0600 and exactly the B6 shape.
  const sw = missionModeFile(fx.sup);
  assert.equal(fs.statSync(sw).mode & 0o777, 0o600);
  const proof = json(sw).proof_id as string;
  assert.match(proof, HC, "the switch names the confirmation");
  assert.deepEqual(json(sw), { v: 1, enabled: true, allow_spawn: false, proof_id: proof, changed_at: MC_T0 });
  assert.deepEqual(readMissionMode(fx.sup), { v: 1, enabled: true, allow_spawn: false, proof_id: proof, changed_at: MC_T0 });
  assert.deepEqual(enableRow(fx.sup, proof), { kind: "cli_override", what, actor: "human_cli", bound_to: `mission_enable:${missionEnableTarget(fx.sup)}` });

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
  assert.equal(await missionCommand(["status"], fx.env, { io: st.io, verifier: key.deps.verifier }), 0);
  assert.match(st.o.out, /^Mission mode: on, since 2026-11-20 10:00 UTC\./);
  assert.match(st.o.out, /claude\s+mission tools/);
  assert.doesNotMatch(st.o.out, /default tools|do not match/);

  // enable again changes nothing and asks nothing: the switch's proof verifies.
  const again = io();
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...key.deps, now: () => MC_T0 + 1, io: again.io })), 0);
  assert.match(again.o.out, /^Mission mode is already on\./);
  assert.equal(json(sw).changed_at, MC_T0);
  assert.equal(key.port.requests.length, 1);

  // disable (no person needed) puts every registration back byte for byte.
  const off = io();
  assert.equal(await missionCommand(["disable"], fx.env, { personPresent: false, now: () => MC_T0 + 60_000, io: off.io }), 0, off.o.err);
  assert.match(off.o.out, /^Mission mode is off\.\nSwitched 7 MCP registrations to the default tools/);
  const now = bytesOf(fx.files);
  for (const f of Object.values(fx.files)) {
    assert.ok(installedBytes.get(f)!.bytes!.equals(now.get(f)!.bytes!), `${f} is back to its installed bytes`);
    assert.equal(installedBytes.get(f)!.mode, now.get(f)!.mode, `${f} keeps its mode`);
  }
  assert.deepEqual(json(sw), { v: 1, enabled: false, allow_spawn: false, proof_id: null, changed_at: MC_T0 + 60_000, by_agent: false });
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
  const key = person(() => MC_T0);
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...key.deps, now: () => MC_T0, write: failThird, io: r.io })), 1);
  assert.equal(calls, 3, "the switch and one registration were written before the failure");
  assert.match(r.o.err, /^align: Mission mode was not changed\. A write failed: synthetic disk full\. Every file Align changed is back as it was\.\n$/);
  assertSameBytes(before, bytesOf(fx.files, [sw]));
  assert.equal(fs.existsSync(sw), false, "the switch file did not exist before, so it is removed");
  assert.equal(missionEnabled(fx.sup, MC_T0 + 10 * MISSION_MODE_CACHE_MS), false);

  // The other direction: from mission mode on, a failed disable leaves everything on.
  // A new window: the first approval was recorded and bound, so it cannot be used again (the switch was put back).
  const second = person(() => MC_T0 + 1_000);
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...second.deps, now: () => MC_T0 + 1_000, io: io().io })), 0);
  assert.equal(key.port.requests.length + second.port.requests.length, 2);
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

test("a re-enable whose switch write fails leaves mission mode on: the approval it spent is retired, so the switch's proof is still the newest", async (t) => {
  const fx = await installed();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const defaultClaude = fs.readFileSync(fx.files.claude);
  const first = person(() => MC_T0);
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...first.deps, now: () => MC_T0, io: io().io })), 0);
  const p1 = readMissionMode(fx.sup)!.proof_id!;
  const db = openDb(path.join(fx.sup, "align.db"));
  t.after(() => db.close());
  const check = missionModeCheck(db, fx.sup, fakeVerifier(), () => {});
  assert.equal(check(readMissionMode(fx.sup)!, MC_T0 + 1), true);
  // One app's registration is back to the default tools (it was reinstalled), so enable has a file to write again.
  fs.writeFileSync(fx.files.claude, defaultClaude);
  assert.equal(mcpProfileStatus(fx.sup, fx.env).registrations.find((x) => x.file === fx.files.claude)?.profile, "default");
  const failAll: MissionWriter = () => {
    throw new Error("synthetic disk full");
  };
  const second = person(() => MC_T0 + 1_000);
  const r = io();
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...second.deps, now: () => MC_T0 + 1_000, write: failAll, io: r.io })), 1);
  assert.equal(second.port.requests.length, 1, "the person approved a new window");
  assert.match(r.o.err, /A write failed: synthetic disk full/);
  assert.equal(readMissionMode(fx.sup)?.proof_id, p1, "the switch is as it was");
  const spent = db.prepare("SELECT confirmation_id, bound_to FROM human_confirmations WHERE kind = 'cli_override' AND confirmation_id <> ?").all(p1).map((x) => ({ ...x }));
  assert.equal(spent.length, 1);
  assert.match(String(spent[0].bound_to), new RegExp(`^${REVOKED_PREFIX}`), "the approval the failed enable spent is retired");
  // align-d still reads the switch as on (past its cache).
  assert.equal(check(readMissionMode(fx.sup)!, MC_T0 + 1_000 + 2 * MISSION_MODE_CACHE_MS), true);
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
  const key = person();
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...key.deps, io: r.io })), 1);
  assert.match(r.o.err, /^align: Mission mode was not changed\. The cursor MCP registration in .*mcp\.json is not the one Align installed/);
  assert.equal(key.port.requests.length, 0, "refused before the approval window");
  assertSameBytes(before, bytesOf(fx.files, [sw]));
  const status = mcpProfileStatus(fx.sup, fx.env).registrations.find((x) => x.name === "cursor MCP");
  assert.equal(status?.profile, "changed");
  // A registration the person removed is reported and skipped, not an error.
  fs.writeFileSync(fx.files.cursor, JSON.stringify({ mcpServers: {} }));
  const ok = io();
  assert.equal(await asTerminal(() => missionCommand(["enable"], fx.env, { ...key.deps, io: ok.io })), 0, ok.o.err);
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
  const key = person(() => MC_T0);
  assert.equal(await asTerminal(() => missionCommand(["enable"], env, { ...key.deps, now: () => MC_T0, io: on.io })), 0, on.o.err);
  const proof = readMissionMode(sup)?.proof_id ?? "";
  assert.match(proof, HC);
  assert.match(on.o.out, /^Mission mode is on\.\nNo Align background service install was found/);
  assert.equal(fs.statSync(sup).mode & 0o777, 0o700);
  const st = io();
  assert.equal(await missionCommand(["status"], env, { io: st.io, verifier: key.deps.verifier }), 0);
  assert.match(st.o.out, /^Mission mode: on, since 2026-11-20 10:00 UTC\.\nNo Align background service install was found/);
  // Status checks the proof as align-d does: under a key that does not verify it (swapped), the switch reads as off.
  const swapped = io();
  assert.equal(await missionCommand(["status"], env, { io: swapped.io, verifier: fakeVerifier({ deviceId: null }) }), 0);
  assert.match(swapped.o.out, /^Mission mode: on in the switch file since 2026-11-20 10:00 UTC, but its approval does not verify, so Align treats it as off\. Run align mission enable again to confirm it\.\n/);
  // A disable revokes the proof; the switch written back on with that old proof id reads as off too.
  assert.equal(await missionCommand(["disable"], env, { io: io().io, now: () => MC_T0 + 1 }), 0);
  fs.writeFileSync(path.join(sup, "mission-mode.json"), JSON.stringify({ v: 1, enabled: true, allow_spawn: false, proof_id: proof, changed_at: MC_T0 + 2 }), { mode: 0o600 });
  const revoked = io();
  assert.equal(await missionCommand(["status"], env, { io: revoked.io, verifier: key.deps.verifier }), 0);
  assert.match(revoked.o.out, /^Mission mode: on in the switch file since .*, but its approval does not verify, so Align treats it as off\./);
});

test("usage: later subcommands, extra words and unknown options exit 2", async () => {
  const env = { ALIGN_HOME: path.join(os.tmpdir(), "align-mc-mission-never-created") };
  for (const argv of [
    [], ["archive"], ["show"], ["show", "--json"], ["list", "--bogus"], ["list", "extra"], ["list", "--all", "--all"], ["archive", "ms_0000000000000000", "--json"],
    // --allow-spawn arrived in PR 4: it is accepted once, by enable only.
    ["pass"], ["failover"], ["enable", "--allow-spawn", "--allow-spawn"], ["disable", "--allow-spawn"], ["status", "--allow-spawn"], ["enable", "--spawn"],
    ["status", "--json"], ["bogus"],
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
  // A switch with no proof (written before PR 3, or by another program) is off in align-d, and status says so.
  assert.match(r.stdout, /^Mission mode: on in the switch file since 2026-11-20 10:00 UTC, but its approval does not verify, so Align treats it as off\. Run align mission enable again to confirm it\./);
  assert.match(r.stdout, /No Align background service install was found/);
  assert.equal(fs.existsSync(path.join(home, ".align")), false);
  const refused = spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), "mission", "enable"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, "align: align mission enable can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assertNoShimRun();
});

test("mcCommand: the registry names all twenty-three commands and an unknown name exits 2 without loading any", async () => {
  const { MC_COMMANDS } = await import("../../src/supervision/mc-cli.ts");
  // PR 5 adds remote and watch; PR 6 adds top, open and update; governed launch adds launch, go, attach, relay, afk and back; the step guard adds guard.
  assert.deepEqual([...MC_COMMANDS].sort(), [
    "afk", "approve-action", "attach", "audit", "back", "boundary", "clean", "deny-action", "fleet", "focus", "go", "guard", "handoff", "lane", "launch", "mission", "mode", "open", "relay", "remote", "top", "update", "watch",
  ]);
  // `sent` is routed by mcCommand (the ledger view, PR 4) but is not in the registry: src/cli.ts sends it there only
  // with a ledger flag (sentLedgerFlags), and plain `align sent` stays the v3 receipt.
  assert.equal(MC_COMMANDS.has("sent"), false);
  const r = io();
  assert.equal(await mcCommand("receipt", [], {}, r.io), 2);
  assert.equal(r.o.err, 'align: unknown command "receipt"\n');
});

test("mission enable --allow-spawn and status read the installed align-d's command line: installed without active push, they say Align starts no worker and how to turn push on", async (t) => {
  const off = await installed();
  t.after(() => fs.rmSync(off.root, { recursive: true, force: true }));
  assert.equal(installedServiceWake(off.sup), false);
  const p = person();
  const out: string[] = [];
  const io = { out: (s: string) => void out.push(s), err: (s: string) => void out.push(s) };
  assert.equal(await asTerminal(() => missionCommand(["enable", "--allow-spawn"], off.env, { ...p.deps, io })), 0, out.join(""));
  assert.ok(out.join("").startsWith(`Mission mode is on, and Align may start worker sessions in new lanes.\n${SPAWN_NEEDS_PUSH_TEXT}\n`), out.join(""));
  out.length = 0;
  assert.equal(await missionCommand(["status"], off.env, { verifier: p.deps.verifier, io }), 0);
  assert.ok(out.join("").includes(`\nStarting worker sessions: allowed. Align may start a worker in a new lane when no open session can take a task.\n${SPAWN_NEEDS_PUSH_TEXT}\n`), out.join(""));
  // Installed with active push (--wake on align-d's command line): the line says only that spawning is allowed.
  const on = await installed(undefined, { wake: true });
  t.after(() => fs.rmSync(on.root, { recursive: true, force: true }));
  assert.equal(installedServiceWake(on.sup), true);
  const q = person();
  out.length = 0;
  assert.equal(await asTerminal(() => missionCommand(["enable", "--allow-spawn"], on.env, { ...q.deps, io })), 0, out.join(""));
  assert.ok(out.join("").startsWith("Mission mode is on, and Align may start worker sessions in new lanes.\n"), out.join(""));
  assert.ok(!out.join("").includes("active push"), out.join(""));
  // No install record: not known.
  assert.equal(installedServiceWake(path.join(off.root, "no-such-home")), null);
  assertNoShimRun();
});

test("install with Mission Control off writes --no-mission-control into the managed service's arguments, where the service's fixed environment cannot carry the switch", async (t) => {
  const serviceText = (fx: Fixture): string => {
    const record = JSON.parse(fs.readFileSync(fx.files.record, "utf8")) as { service: { file: string } | null };
    assert.ok(record.service, "this platform has a managed service");
    return fs.readFileSync(record.service.file, "utf8");
  };
  if (process.platform !== "darwin" && process.platform !== "linux") return t.skip("no managed service file on this platform");
  const off = await installed(undefined, { missionControl: false });
  t.after(() => fs.rmSync(off.root, { recursive: true, force: true }));
  const text = serviceText(off);
  // The arguments of the service: supervise up --no-mission-control --home <home>.
  assert.match(text, /supervise(?:<\/string>\s*<string>|"?\s+"?)up(?:<\/string>\s*<string>|"?\s+"?)--no-mission-control/);
  assert.doesNotMatch(text, /ALIGN_MISSION_CONTROL/, "Align writes the service's environment, and the switch is not in it");
  assert.ok(off.lines.includes("Watches, alerts and the Slack remote stay off for this service, even while mission mode is on (--no-mission-control). To allow them, uninstall and install again without it."), off.lines.join("\n"));
  assert.ok(off.lines.includes("Start with align supervise up --no-mission-control."), off.lines.join("\n"));

  // The default install carries no such argument: Mission Control is on.
  const on = await installed();
  t.after(() => fs.rmSync(on.root, { recursive: true, force: true }));
  assert.doesNotMatch(serviceText(on), /no-mission-control/);
  assert.ok(on.lines.includes("Start with align supervise up."), on.lines.join("\n"));
  assert.ok(!on.lines.some((l) => l.includes("no-mission-control")));
});

test("align supervise install --no-mission-control, or ALIGN_MISSION_CONTROL=0 in the installing shell, turns Mission Control off for the managed service", async (t) => {
  if (process.platform !== "darwin" && process.platform !== "linux") return t.skip("no managed service file on this platform");
  // The built CLI (npm test builds it first): install refuses to run from source.
  const cli = path.join(PKG, "dist", "cli.js");
  const install = (args: string[], extraEnv: Record<string, string> = {}): { out: string; service: string } => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-install-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, "home");
    const sup = path.join(home, ".align-local");
    fs.mkdirSync(home);
    const env = mcChildEnv({
      PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"),
      XDG_CONFIG_HOME: path.join(home, "config"), ALIGN_ALLOW_UNSUPPORTED_NODE: "1", ...extraEnv,
    });
    // No --start: the service file is written and nothing is loaded.
    const r = spawnSync(process.execPath, [cli, "supervise", "install", "--no-mcp", ...args], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const record = JSON.parse(fs.readFileSync(path.join(sup, "supervise-install.json"), "utf8")) as { service: { file: string } };
    return { out: r.stdout, service: fs.readFileSync(record.service.file, "utf8") };
  };
  const flag = install(["--no-mission-control"]);
  assert.match(flag.out, /Start with align supervise up --no-mission-control\.\n/);
  assert.match(flag.out, /Watches, alerts and the Slack remote stay off for this service, even while mission mode is on \(--no-mission-control\)\./);
  assert.match(flag.service, /--no-mission-control/);
  // What the README told a person to do before: the variable in the shell that installs. It is not ignored.
  const byEnv = install([], { ALIGN_MISSION_CONTROL: "0" });
  assert.match(byEnv.out, /Start with align supervise up --no-mission-control\.\n/);
  assert.match(byEnv.service, /--no-mission-control/);
  assert.doesNotMatch(byEnv.service, /ALIGN_MISSION_CONTROL/);
  // The default, and any other value of the variable: on.
  for (const on of [install([]), install([], { ALIGN_MISSION_CONTROL: "1" })]) {
    assert.match(on.out, /Start with align supervise up\.\n/);
    assert.doesNotMatch(on.service, /no-mission-control/);
  }
  assertNoShimRun();
});
