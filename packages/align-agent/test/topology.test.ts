import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { helpForCommand, TOP_LEVEL_V3_COMMANDS } from "../src/cli.ts";
import { applySafeDoctorFixes, findAlignAppDir } from "../src/commands/auth.ts";
import { commandHelp } from "../src/commands/common.ts";
import crypto from "node:crypto";
import { inspectLocalTopology, inspectLocalTopologySync, probeServiceHealth } from "../src/local-topology.ts";
import { MC_COMMANDS } from "../src/supervision/mc-cli.ts";
import { PIPE_PREFIX, ensureIpcSalt, ipcEndpoint, listenIpc } from "../src/supervision/platform/ipc.ts";
import { loadV3Config } from "../src/supervision/v3/config.ts";
import { consumeOnceRule, requestRule } from "../src/supervision/v3/rules.ts";
import { openV3Store } from "../src/supervision/v3/store.ts";
import { dayKey } from "../src/supervision/v3/spend.ts";
import { makeEnv, runCli, type TestEnv } from "./helpers.ts";
import { mustEnroll, softwareHelper } from "./supervision/v3-support/software-helper.ts";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function freshEnv(extra: NodeJS.ProcessEnv = {}): TestEnv {
  const t = makeEnv(extra);
  cleanups.push(() => t.cleanup());
  return t;
}

async function startMockHealthSocket(socketPath: string, payload: Record<string, unknown>): Promise<http.Server> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return server;
}

async function createStaleSocket(socketPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  // Bind a Unix socket and destroy its server fd without unlinking (leaving a dead socket entry).
  // Node unlinks on server.close() by default, so copy/rebind via a short child or leave an orphan by listening on a socket then crashing/skipping unlink.
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(socketPath, () => resolve());
  });
  // Detach handle without letting Node unlink the path: rename the socket, close server, rename back.
  const tmpPath = `${socketPath}.keep`;
  fs.renameSync(socketPath, tmpPath);
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  fs.renameSync(tmpPath, socketPath);
}

function setupPopulatedV3(supervisionHome: string, workspaceHome: string): { v3Home: string } {
  fs.mkdirSync(supervisionHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(supervisionHome, 0o700);
  const v3Home = path.join(supervisionHome, "v3");
  const db = openV3Store(v3Home);
  try {
    const now = Date.now();
    db.prepare("INSERT INTO v3_enrollment(device_id, public_key, enrolled_at) VALUES (?, ?, ?)").run(
      "0123456789abcdef0123456789abcdef",
      "B".repeat(88),
      now,
    );
    db.prepare(
      `INSERT INTO v3_rules(id, kind, subject, binding, scope, statement_sha256, decision_payload, decision_signature, device_id, policy_rev, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run("r_repo1", "repo", "repo-hash-1", "{}", "always", "a".repeat(64), "{}", "sig", "0123456789abcdef0123456789abcdef", now);
    db.prepare(
      `INSERT INTO v3_rules(id, kind, subject, binding, scope, statement_sha256, decision_payload, decision_signature, device_id, policy_rev, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run("r_person1", "person", "ws_1\0u_2\0send", "{}", "always", "b".repeat(64), "{}", "sig", "0123456789abcdef0123456789abcdef", now);
    db.prepare(
      "INSERT INTO v3_spend(id, day, conversation_id, reserved_micros, settled_micros, state, ts) VALUES (?, ?, ?, ?, ?, 'settled', ?)",
    ).run("s_1", dayKey(now), "c_1", 250_000, 120_000, now);
    db.prepare(
      `INSERT INTO v3_inbox(id, workspace, sender, action, summary, sha256, byte_length, received_at, surfaced_at, state)
       VALUES (?, 'ws_1', 'u_2', 'review', 'Check diff', ?, 42, ?, NULL, 'received')`,
    ).run("in_1", "c".repeat(64), now);
    db.prepare(
      `INSERT INTO v3_inbox(id, workspace, sender, action, summary, sha256, byte_length, received_at, surfaced_at, state)
       VALUES (?, 'ws_1', 'u_3', 'change', 'Patch auth', ?, 88, ?, NULL, 'waiting')`,
    ).run("in_2", "d".repeat(64), now);
  } finally {
    db.close();
  }
  fs.writeFileSync(path.join(v3Home, "enabled"), "1\n", { mode: 0o600 });
  fs.writeFileSync(path.join(v3Home, "config.json"), JSON.stringify({ model: "gpt-6.1-sol" }), { mode: 0o600 });
  fs.writeFileSync(path.join(v3Home, "openai.key"), "sk-test-synthetic-key\n", { mode: 0o600 });
  fs.writeFileSync(path.join(v3Home, "relay.json"), JSON.stringify({ workspaceHome }), { mode: 0o600 });
  const helperDir = path.join(v3Home, "bin");
  fs.mkdirSync(helperDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(helperDir, "align-confirm-helper"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  return { v3Home };
}

/** Three saved permissions signed with this computer's own key, and one for a single request, which was used. */
async function savePermissions(v3Home: string): Promise<void> {
  const db = openV3Store(v3Home);
  try {
    db.exec("DELETE FROM v3_enrollment");
    const cfg = loadV3Config({ ALIGN_SUPERVISION_HOME: path.dirname(v3Home) }), helper = softwareHelper(Date.now);
    await mustEnroll(db, cfg, helper);
    const save = async (kind: "repo" | "person", subject: string, choice: "always" | "once"): Promise<string> => {
      const rule = await requestRule(db, cfg, helper, { kind, subject, binding: "{}", statement: "Synthetic permission.", choices: [choice] });
      assert.ok(typeof rule !== "string", String(rule));
      return rule.id;
    };
    await save("repo", "signed-repo-1", "always");
    await save("repo", "signed-repo-2", "always");
    await save("person", "ws_1\0u_2\0receive", "always");
    assert.ok(consumeOnceRule(db, await save("repo", "signed-repo-3", "once"), Date.now()));
  } finally {
    db.close();
  }
}

describe("local-topology read-only guarantees", () => {
  test("inspectLocalTopology and inspectLocalTopologySync never create missing state dirs", async () => {
    const t = freshEnv();
    const supHome = path.join(t.root, "home", ".align-local");
    const v3Home = path.join(supHome, "v3");
    assert.equal(fs.existsSync(t.home), false);
    assert.equal(fs.existsSync(supHome), false);
    assert.equal(fs.existsSync(v3Home), false);

    const syncTop = inspectLocalTopologySync(t.env);
    const asyncTop = await inspectLocalTopology(t.env);

    assert.equal(fs.existsSync(t.home), false, "workspace home was not created");
    assert.equal(fs.existsSync(supHome), false, "supervision home was not created");
    assert.equal(fs.existsSync(v3Home), false, "v3 home was not created");

    assert.equal(syncTop.stores.workspace.exists, false);
    assert.equal(syncTop.stores.supervision.exists, false);
    assert.equal(syncTop.stores.v3.exists, false);
    assert.equal(asyncTop.v3.armed, false);
    assert.equal(asyncTop.v3.setUp, false);
    assert.equal(asyncTop.service.running, false);
    assert.deepEqual(asyncTop.warnings, []);
  });

  test("respects ALIGN_SUPERVISION_HOME, recorded supervision-home, and ALIGN_V3_HOME without mutating disk", async () => {
    const t = freshEnv();
    const customSup = path.join(t.root, "custom-sup");
    const customV3 = path.join(t.root, "custom-v3");
    const top = await inspectLocalTopology({
      ...t.env,
      ALIGN_SUPERVISION_HOME: customSup,
      ALIGN_V3_HOME: customV3,
    });
    assert.equal(top.paths.supervisionHome, customSup);
    assert.equal(top.paths.supervisionSource, "env");
    assert.equal(top.paths.v3Home, customV3);
    assert.equal(top.paths.v3Source, "env");
    assert.equal(fs.existsSync(customSup), false);
    assert.equal(fs.existsSync(customV3), false);
  });
});

describe("unified align status and --json", () => {
  test("align status preserves existing workspace lines and appends Reviews/Inbox/Service without creating missing supervision dirs", async () => {
    const t = freshEnv();
    const supHome = path.join(t.root, "home", ".align-local");
    const res = await runCli(t, ["status"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /^Align \S+ {2}home /m);
    assert.match(res.stdout, /^ {2}Identity:/m);
    assert.match(res.stdout, /^ {2}Last sync:/m);
    assert.match(res.stdout, /^ {2}Hooks:/m);
    assert.match(res.stdout, /^ {2}Outbox:/m);
    assert.match(res.stdout, /^ {2}Shares:/m);
    assert.match(res.stdout, /^ {2}Unpriced:/m);
    assert.match(res.stdout, /^ {2}Reviews: {4}off \(run `align on`/m);
    assert.equal(fs.existsSync(supHome), false, "status never creates missing supervision dir");
  });

  test("align status always says whether the background service runs, and passes on why it sends no notices", async () => {
    const t = freshEnv();
    const line = async (sup: string): Promise<string> => {
      const res = await runCli(t, ["status"], { ALIGN_SUPERVISION_HOME: sup });
      assert.equal(res.code, 0, res.stderr);
      return res.stdout.split("\n").filter((l) => /^ {2}(Service|Notices):/.test(l)).join("\n");
    };
    // Reviews were never set up in any of these homes.
    assert.equal(await line(path.join(t.root, "sup-none")), "  Service:    stopped (start it with `align open`)");
    const stale = path.join(t.root, "sup-stale");
    await createStaleSocket(path.join(stale, "supervise.sock"));
    assert.equal(await line(stale), "  Service:    stopped (stale socket; run `align doctor --fix` or `align open`)");
    const off = path.join(t.root, "sup-off");
    await startMockHealthSocket(path.join(off, "supervise.sock"), { ok: true, pid: 48121, version: "0.0.0-synthetic", mission_off: "Mission Control's notices are off (synthetic)." });
    assert.equal(await line(off), "  Service:    running (pid 48121)\n  Notices:    Mission Control's notices are off (synthetic).");
    // It took the connection and does not answer: it runs.
    const slow = path.join(t.root, "sup-slow", "supervise.sock");
    fs.mkdirSync(path.dirname(slow), { recursive: true, mode: 0o700 });
    const silent = http.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(slow, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => (silent.closeAllConnections(), silent.close(() => resolve()))));
    assert.equal(await line(path.dirname(slow)), "  Service:    running, but it did not answer in time");
  });

  test("align status and align status --json report populated v3 coordination, inbox counts, and live service health", async () => {
    const t = freshEnv();
    const supHome = path.join(t.root, "sup-live");
    fs.mkdirSync(t.home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(t.home, "supervision-home"), `${supHome}\n`, { mode: 0o600 });
    await savePermissions(setupPopulatedV3(supHome, t.home).v3Home);
    const sockPath = path.join(supHome, "supervise.sock");
    await startMockHealthSocket(sockPath, { ok: true, pid: 48120, version: "0.3.2", journal_mode: "wal", guardrails: true });

    const textRes = await runCli(t, ["status"], { ALIGN_SUPERVISION_HOME: supHome });
    assert.equal(textRes.code, 0, textRes.stderr);
    assert.match(textRes.stdout, /Reviews:\s+on \(gpt-6\.1-sol; \$0\.12 \/ \$5\.00 today; 3 saved permissions on this computer; `align v3 status` for details\)/);
    assert.match(textRes.stdout, /Inbox:\s+linked \(1 unread, 1 waiting for you; `align inbox`\)/);
    assert.match(textRes.stdout, /Service:\s+running \(pid 48120\)/);

    const jsonRes = await runCli(t, ["status", "--json"], { ALIGN_SUPERVISION_HOME: supHome });
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.paths.workspaceHome, t.home);
    assert.equal(parsed.paths.supervisionHome, supHome);
    assert.equal(parsed.coordination.armed, true);
    assert.equal(parsed.coordination.enrolled, true);
    assert.equal(parsed.coordination.model, "gpt-6.1-sol");
    assert.equal(parsed.coordination.dailySpendMicros, 120_000);
    // The two rows that no key of this computer signed, and the one that was used, are not saved permissions.
    assert.equal(parsed.coordination.savedPermissions, 3);
    assert.equal(parsed.coordination.inbox.linked, true);
    assert.equal(parsed.coordination.inbox.unread, 1);
    assert.equal(parsed.coordination.inbox.waitingForYou, 1);
    assert.equal(parsed.service.running, true);
    assert.equal(parsed.service.pid, 48120);
  });
});

describe("comprehensive align doctor (--online, --fix, --json)", () => {
  test("align doctor is read-only when state dirs are missing and exits 0 with no false FAILs", async () => {
    const t = freshEnv();
    const supHome = path.join(t.root, "home", ".align-local");
    const res = await runCli(t, ["doctor", "--json"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(fs.existsSync(t.home), false, "doctor does not create missing workspace home");
    assert.equal(fs.existsSync(supHome), false, "doctor does not create missing supervision home");

    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    const byName = new Map<string, { level: string; detail: string }>(parsed.checks.map((c: { name: string; level: string; detail: string }) => [c.name, c]));
    assert.equal(byName.get("node")?.level, "OK");
    assert.equal(byName.get("state dirs")?.level, "OK");
    assert.equal(byName.get("state link")?.level, "OK");
    assert.equal(byName.get("reviews (v3)")?.level, "OK");
    assert.equal(byName.get("service")?.level, "OK");
  });

  test("align doctor detects workspace/supervision overlap, credential contamination, and pointer mismatches", async () => {
    const t = freshEnv();
    fs.mkdirSync(t.home, { recursive: true, mode: 0o700 });

    // Overlap check
    const overlap = await runCli(t, ["doctor", "--json"], { ALIGN_SUPERVISION_HOME: t.home });
    assert.equal(overlap.code, 1);
    const overlapJson = JSON.parse(overlap.stdout);
    assert.equal(overlapJson.ok, false);
    assert.ok(overlapJson.checks.some((c: { name: string; level: string }) => c.name === "state dirs" && c.level === "FAIL"));

    // Credential contamination check
    const badSup = path.join(t.root, "bad-sup");
    fs.mkdirSync(badSup, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(badSup, "credentials.json"), "{}", { mode: 0o600 });
    const contam = await runCli(t, ["doctor", "--json"], { ALIGN_SUPERVISION_HOME: badSup });
    assert.equal(contam.code, 1);
    assert.ok(JSON.parse(contam.stdout).checks.some((c: { name: string; level: string; detail: string }) => c.name === "state dirs" && c.level === "FAIL" && /workspace credentials/.test(c.detail)));

    // Pointer mismatch check
    const goodSup = path.join(t.root, "good-sup");
    const otherWs = path.join(t.root, "other-ws");
    setupPopulatedV3(goodSup, otherWs);
    fs.writeFileSync(path.join(t.home, "supervision-home"), `${path.join(t.root, "wrong-sup")}\n`, { mode: 0o600 });
    const mismatch = await runCli(t, ["doctor", "--json"], { ALIGN_SUPERVISION_HOME: goodSup });
    const mismatchJson = JSON.parse(mismatch.stdout);
    assert.ok(mismatchJson.checks.some((c: { name: string; level: string; detail: string }) => c.name === "state link" && c.level === "WARN" && /supervision-home/.test(c.detail)));
  });

  test("doctor --fix on Windows makes and reports no chmod repair (no mode bits there); elsewhere it tightens the same stores", () => {
    const t = freshEnv();
    const supHome = path.join(t.root, "sup-win");
    fs.mkdirSync(t.home, { recursive: true, mode: 0o755 });
    fs.chmodSync(t.home, 0o755);
    const { v3Home } = setupPopulatedV3(supHome, t.home);
    fs.chmodSync(supHome, 0o755);
    fs.writeFileSync(path.join(supHome, "align.db"), "", { mode: 0o644 });
    fs.chmodSync(path.join(supHome, "align.db"), 0o644);
    const env = { ...t.env, ALIGN_SUPERVISION_HOME: supHome };
    const win = applySafeDoctorFixes(inspectLocalTopologySync(env, { platform: "win32" }), "win32");
    assert.deepEqual(win.filter((f) => f.startsWith("chmod")), [], "no chmod line on Windows");
    assert.equal(fs.statSync(supHome).mode & 0o777, 0o755, "nothing was changed");
    assert.equal(fs.statSync(path.join(supHome, "align.db")).mode & 0o777, 0o644);
    assert.equal(fs.statSync(t.home).mode & 0o777, 0o755);
    const mac = applySafeDoctorFixes(inspectLocalTopologySync(env, { platform: "darwin" }), "darwin");
    assert.ok(mac.includes(`chmod 700 ${supHome}`) && mac.includes(`chmod 600 ${path.join(supHome, "align.db")}`), mac.join("\n"));
    assert.equal(fs.statSync(supHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(v3Home).mode & 0o777, 0o700);
  });

  test("align doctor --fix repairs loose permissions, prunes stale socket, refreshes supervision-home, and preserves live sockets and data", async () => {
    const t = freshEnv();
    const supHome = path.join(t.root, "sup-fix");
    fs.mkdirSync(t.home, { recursive: true, mode: 0o755 });
    fs.chmodSync(t.home, 0o755);
    const credsPath = path.join(t.home, "credentials.json");
    fs.writeFileSync(credsPath, JSON.stringify({ signed_out: true }), { mode: 0o644 });
    fs.chmodSync(credsPath, 0o644);
    fs.writeFileSync(path.join(t.home, "supervision-home"), `${path.join(t.root, "stale-target")}\n`, { mode: 0o600 });

    const { v3Home } = setupPopulatedV3(supHome, t.home);
    fs.chmodSync(supHome, 0o755);
    fs.chmodSync(v3Home, 0o755);
    fs.chmodSync(path.join(v3Home, "openai.key"), 0o644);
    fs.chmodSync(path.join(v3Home, "state.db"), 0o644);

    const staleSock = path.join(supHome, "supervise.sock");
    await createStaleSocket(staleSock);
    assert.equal(fs.existsSync(staleSock), true);

    // Without --fix: reports FAIL and leaves everything untouched on disk.
    const before = await runCli(t, ["doctor"], { ALIGN_SUPERVISION_HOME: supHome });
    assert.equal(before.code, 1);
    assert.match(before.stdout, /FAIL {2}align home/);
    assert.match(before.stdout, /FAIL {2}state dirs/);
    assert.match(before.stdout, /WARN {2}service\s+stale socket/);
    assert.equal(fs.statSync(t.home).mode & 0o777, 0o755, "doctor without --fix does not chmod workspace home");
    assert.equal(fs.statSync(supHome).mode & 0o777, 0o755, "doctor without --fix does not chmod supervision home");
    assert.equal(fs.existsSync(staleSock), true, "doctor without --fix does not delete stale socket");

    // With --fix: performs only safe repairs and exits 0.
    const after = await runCli(t, ["doctor", "--fix"], { ALIGN_SUPERVISION_HOME: supHome });
    assert.equal(after.code, 0, after.stdout + after.stderr);
    assert.match(after.stdout, /FIXED chmod 700/);
    assert.match(after.stdout, /FIXED chmod 600/);
    assert.match(after.stdout, /FIXED removed stale socket/);
    assert.match(after.stdout, /FIXED updated supervision-home pointer/);
    assert.match(after.stdout, /Next steps:/);

    assert.equal(fs.statSync(t.home).mode & 0o777, 0o700);
    assert.equal(fs.statSync(credsPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(supHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(v3Home).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(v3Home, "openai.key")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(v3Home, "state.db")).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(staleSock), false, "stale dead socket removed");
    assert.equal(fs.readFileSync(path.join(v3Home, "openai.key"), "utf8"), "sk-test-synthetic-key\n", "key contents untouched");
    assert.equal(fs.readFileSync(path.join(t.home, "supervision-home"), "utf8").trim(), supHome);

    // Live socket is NEVER pruned by --fix.
    await startMockHealthSocket(staleSock, { ok: true, pid: 9999, version: "0.3.2" });
    const withLive = await runCli(t, ["doctor", "--fix", "--json"], { ALIGN_SUPERVISION_HOME: supHome });
    assert.equal(withLive.code, 0, withLive.stderr);
    const liveJson = JSON.parse(withLive.stdout);
    assert.equal(fs.existsSync(staleSock), true, "live socket is preserved");
    assert.equal(liveJson.topology.service.running, true);
    assert.equal(liveJson.fixes.length, 0);
  });

  test("align doctor --online probes server reachability while offline doctor makes zero HTTP calls", async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      if (req.url === "/api/v2/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const addr = srv.address() as net.AddressInfo;
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    const t = freshEnv({ ALIGN_SERVER: serverUrl });
    const offline = await runCli(t, ["doctor", "--json"]);
    assert.equal(offline.code, 0, offline.stderr);
    assert.equal(hits, 0, "offline doctor never contacts server");

    const online = await runCli(t, ["doctor", "--online", "--json"]);
    assert.equal(online.code, 0, online.stderr);
    assert.equal(hits, 1, "online doctor hits /api/v2/health");
    const onlineJson = JSON.parse(online.stdout);
    assert.ok(onlineJson.checks.some((c: { name: string; level: string; detail: string }) => c.name === "server" && c.level === "OK" && c.detail.includes(serverUrl)));
  });
});

describe("trimmed align --help, align advanced, and align start", () => {
  test("align --help is focused on core daily verbs while align advanced lists power commands and per-command help works for all", async () => {
    const t = freshEnv();
    const help = await runCli(t, ["--help"]);
    assert.equal(help.code, 0, help.stderr);
    for (const verb of ["start", "login", "install", "status", "doctor", "on", "off", "inbox", "approve", "drafts", "sent", "undo", "limit", "permissions", "advanced"]) {
      assert.match(help.stdout, new RegExp(`  align ${verb}(?: |$)`, "m"), `default help includes ${verb}`);
    }
    assert.doesNotMatch(help.stdout, /align data-sharing/, "power commands live under align advanced");
    assert.doesNotMatch(help.stdout, /align excerpt/, "excerpt commands live under align advanced");
    assert.doesNotMatch(help.stdout, /\u2014/, "zero em dashes in help output");

    const adv = await runCli(t, ["advanced"]);
    assert.equal(adv.code, 0, adv.stderr);
    for (const verb of ["sessions", "goals", "share", "budget", "data-sharing", "excerpt", "supervise", "logout", "uninstall", "sync"]) {
      assert.match(adv.stdout, new RegExp(`  align ${verb}(?: |$)`, "m"), `advanced help includes ${verb}`);
    }
    assert.doesNotMatch(adv.stdout, /\u2014/, "zero em dashes in advanced help output");

    // Per-command help still works for both core and advanced verbs.
    for (const [cmd, pattern] of [
      ["doctor", /align doctor \[--online\] \[--fix\] \[--json\]/],
      ["status", /align status \[--json\]/],
      ["start", /align start/],
      ["budget", /monthly team budget/],
      ["share", /align share <session\|--latest>/],
      ["bind", /align bind <session> --goal <ref\|none>/],
    ] as const) {
      const r = await runCli(t, [cmd, "--help"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, pattern);
    }
  });

  test("align <command> --help prints that command's own lines for every command, and names what it takes", () => {
    const dispatched = [...fs.readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8").matchAll(/^      case "([a-z-]+)":/gm)].map((m) => m[1]);
    assert.ok(dispatched.length > 20, `found only ${dispatched}`);
    const everything = commandHelp("no-such-command");
    const silent = [...new Set([...dispatched, ...TOP_LEVEL_V3_COMMANDS, ...MC_COMMANDS])].filter((cmd) => helpForCommand(cmd) === everything);
    assert.deepEqual(silent, [], "these print the whole help instead of their own");
    for (const [alias, cmd] of [["pod", "team"], ["receipt", "sent"], ["revoke", "permissions"]]) {
      assert.equal(helpForCommand(alias), helpForCommand(cmd));
      assert.match(helpForCommand(alias), new RegExp(`alias: align ${alias}`));
    }
    assert.match(helpForCommand("approve"), /ho_[\s\S]*ap_[\s\S]*with no id, list/);
    assert.match(helpForCommand("excerpt"), /--confirm <preview code>/);
    assert.doesNotMatch(helpForCommand("install"), /--all/, "--all picks the same apps as no option");
  });

  test("align start resolves ALIGN_APP_DIR, ancestor repo root, and ~/.align-app, and prints instructions when CLI-only", async () => {
    const t = freshEnv();
    const emptyCwd = path.join(t.root, "empty-cwd");
    fs.mkdirSync(emptyCwd, { recursive: true });

    // No checkout anywhere -> null and helpful instructions (no ~/.align created).
    assert.equal(findAlignAppDir(t.env, emptyCwd), null);
    const missing = await runCli(t, ["start"], { ALIGN_APP_DIR: path.join(t.root, "does-not-exist") });
    assert.equal(missing.code, 1);
    assert.match(missing.stdout, /No local Align web app checkout was found/);
    assert.match(missing.stdout, /align login/);
    assert.match(missing.stdout, /npm run quickstart/);
    assert.equal(fs.existsSync(t.home), false, "align start does not create ALIGN_HOME");

    // Mock Align app checkout in ~/.align-app.
    const defaultApp = path.join(t.root, "home", ".align-app");
    fs.mkdirSync(path.join(defaultApp, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(defaultApp, "package.json"), JSON.stringify({ name: "align", scripts: { quickstart: "node scripts/quickstart.mjs" } }));
    fs.writeFileSync(
      path.join(defaultApp, "scripts", "quickstart.mjs"),
      "process.stdout.write('MOCK_QUICKSTART:' + process.argv.slice(2).join(',') + '\\n');\n",
    );
    assert.equal(findAlignAppDir(t.env, emptyCwd), defaultApp);

    // Ancestor checkout beats ~/.align-app; ALIGN_APP_DIR beats ancestor.
    const ancestorApp = path.join(t.root, "repo-root");
    const nestedCwd = path.join(ancestorApp, "packages", "sub");
    fs.mkdirSync(nestedCwd, { recursive: true });
    fs.writeFileSync(path.join(ancestorApp, "package.json"), JSON.stringify({ name: "align", scripts: { dev: "next dev" } }));
    assert.equal(findAlignAppDir(t.env, nestedCwd), ancestorApp);
    assert.equal(findAlignAppDir({ ...t.env, ALIGN_APP_DIR: defaultApp }, nestedCwd), defaultApp);

    // Actually executing `align start --prod` via ALIGN_APP_DIR runs scripts/quickstart.mjs with forwarded args.
    const launched = await runCli(t, ["start", "--prod"], { ALIGN_APP_DIR: defaultApp });
    assert.equal(launched.code, 0, launched.stderr);
    assert.match(launched.stdout, /MOCK_QUICKSTART:--prod/);
  });
});

describe("Windows named pipe health probe (PR 6 B4.6, D40)", () => {
  // The pipe name is redirected to a Unix socket under /tmp (net.createConnection and the server's listen are the only
  // calls replaced), so the proof and the /health request run over a real connection. Homes, pids and versions are
  // SYNTHETIC.
  const posixOnly = { skip: process.platform === "win32" ? "Unix sockets are POSIX only (no Windows runner)" : false };

  test("win32: the unset name is not running and is never connected to; nothing is ever reported stale", async (t) => {
    const connect = t.mock.method(net, "createConnection", () => {
      throw new Error("a probe must not connect to this name");
    });
    const health = await probeServiceHealth(PIPE_PREFIX + "unset", 250, "win32");
    assert.equal(health.socketExists, false);
    assert.equal(health.running, false);
    assert.equal(health.staleSocket, false);
    assert.equal(connect.mock.callCount(), 0);
  });

  test("win32: a proven align-d answers /health with no stat of the pipe; a holder that fails the proof is not running, not stale", posixOnly, async (t) => {
    const dir = fs.mkdtempSync("/tmp/align-mc-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    ensureIpcSalt(dir, { secureFile: () => {} });
    const pipe = ipcEndpoint(dir, "win32");
    const alignSock = path.join(dir, "a.sock");
    const squatSock = path.join(dir, "s.sock");
    let target = alignSock;
    const realConnect = net.createConnection;
    t.mock.method(net, "createConnection", ((p: unknown, ...rest: unknown[]) => (realConnect as (...a: unknown[]) => net.Socket).call(net, p === pipe ? target : p, ...rest)) as typeof net.createConnection);
    const server = http.createServer((req, res) => {
      res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: 4242, version: "0.0.0-synthetic", journal_mode: "wal", guardrails: false }));
    });
    (server as unknown as { listen: (p: string, cb: () => void) => void }).listen = (_p, cb) => {
      net.Server.prototype.listen.call(server, alignSock, cb);
    };
    await listenIpc(server, pipe, "win32");
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const lstat = t.mock.method(fs, "lstatSync");
    const stat = t.mock.method(fs, "statSync");
    const up = await probeServiceHealth(pipe, 1000, "win32");
    assert.deepEqual({ running: up.running, exists: up.socketExists, pid: up.pid, version: up.version, stale: up.staleSocket }, { running: true, exists: true, pid: 4242, version: "0.0.0-synthetic", stale: false });
    assert.equal(lstat.mock.calls.filter((c) => c.arguments[0] === pipe).length + stat.mock.calls.filter((c) => c.arguments[0] === pipe).length, 0, "the pipe is never stat-ed");

    const squatter = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", () => sock.write(crypto.randomBytes(32)));
    });
    await new Promise<void>((resolve) => squatter.listen(squatSock, resolve));
    cleanups.push(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
    target = squatSock;
    const squatted = await probeServiceHealth(pipe, 1000, "win32");
    assert.equal(squatted.running, false);
    assert.equal(squatted.staleSocket, false);
    assert.match(squatted.error ?? "", /^Align is not running at .*its answer was wrong/);
  });
});
