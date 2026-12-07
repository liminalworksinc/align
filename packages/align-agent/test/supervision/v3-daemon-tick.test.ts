// What the daemon does for v3 on its own, with nobody asking: follow `align v3 on` and `off`, and keep nothing past
// its time. The container runtime here is a stand-in script, so no container starts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { pricesFor } from "../../src/supervision/v3/config.ts";
import { recordTransfer, transferBytes } from "../../src/supervision/v3/receipts.ts";
import { openV3Store } from "../../src/supervision/v3/store.ts";
import { startV3Runtime, stopV3Runtime, v3Runtime } from "../../src/supervision/v3/tools.ts";
import { scratchDir } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-tick-");
const saved = { ALIGN_V3: process.env.ALIGN_V3, ALIGN_V3_DOCKER: process.env.ALIGN_V3_DOCKER, ALIGN_OPENAI_MODEL: process.env.ALIGN_OPENAI_MODEL };
const fakeDocker = path.join(scratch, "docker");
fs.writeFileSync(fakeDocker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
after(() => {
  stopV3Runtime();
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  fs.rmSync(scratch, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60_000;
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** Bytes recorded in the past were also stored then: the sweep keeps a file written since its cutoff. */
const storedAt = (v3: string, text: string, at: number): void => { fs.utimesSync(path.join(v3, "blobs", sha(text)), at / 1000, at / 1000); };

test("the tick creates nothing before setup, and once v3 is on it sweeps what is past its time", () => {
  delete process.env.ALIGN_V3;
  process.env.ALIGN_V3_DOCKER = fakeDocker;
  const home = fs.mkdtempSync(path.join(scratch, "daemon-"));

  startV3Runtime(home);
  assert.deepEqual(fs.readdirSync(home), [], "with v3 never set up the daemon writes nothing");

  // A home that was set up and used: one transfer from 31 days ago, one from yesterday.
  const v3 = path.join(home, "v3");
  const db = openV3Store(v3);
  const row = { grantId: "g_0123456789abcdef0123456789abcdef", ruleId: "r_rule-1", conversationId: "c_conv-1", turn: 1, step: 0,
    direction: "to_provider", destination: "api.openai.com/v1/responses", account: "dedicated Align key", model: "test-model",
    redactions: 0, outcome: "sent" } as const;
  recordTransfer(db, v3, row, Buffer.from("sent long ago"), Date.now() - 31 * DAY);
  storedAt(v3, "sent long ago", Date.now() - 31 * DAY);
  recordTransfer(db, v3, { ...row, grantId: "g_1123456789abcdef0123456789abcdef" }, Buffer.from("sent yesterday"), Date.now() - DAY);
  db.close();

  // v3 is off and the home exists: the sweep still runs, so turning v3 off never keeps bytes past their time.
  startV3Runtime(home);
  assert.equal(transferBytes(v3, sha("sent long ago")), null);
  assert.equal(transferBytes(v3, sha("sent yesterday"))?.toString(), "sent yesterday");

  // `align v3 on` while the daemon runs: the next tick picks it up. Nothing here needs a person or a network.
  fs.writeFileSync(path.join(v3, "enabled"), "");
  assert.doesNotThrow(() => startV3Runtime(home));
  assert.equal(fs.existsSync(path.join(v3, "relay.json")), false, "requests between people stay off until they are set up");
  fs.rmSync(path.join(v3, "enabled"));
  assert.doesNotThrow(() => startV3Runtime(home));
});

test("startV3Runtime stops the runner when the enabled marker disappears", () => {
  delete process.env.ALIGN_V3;
  const log = path.join(scratch, "docker-calls.log");
  const loggingDocker = path.join(scratch, "docker-log");
  fs.writeFileSync(loggingDocker, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
  process.env.ALIGN_V3_DOCKER = loggingDocker;
  const home = fs.mkdtempSync(path.join(scratch, "daemon-stop-"));
  const v3 = path.join(home, "v3");
  fs.mkdirSync(v3, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(v3, "enabled"), "");

  startV3Runtime(home);
  const before = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  fs.rmSync(path.join(v3, "enabled"));
  startV3Runtime(home);
  const afterLog = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  assert.ok(afterLog.length > before.length, "runner.stopAll() invoked docker cleanup when enabled marker disappeared");
  assert.match(afterLog.slice(before.length), /ps --all --quiet --filter label=align\.v3\.home=/);
});

test("a daemon that starts after `align v3 off` still sweeps what is past its time", async () => {
  delete process.env.ALIGN_V3;
  process.env.ALIGN_V3_DOCKER = fakeDocker;
  // The daemon's socket path has to be short.
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-v3-tick-"));
  const home = path.join(root, "sup");
  const v3 = path.join(home, "v3");
  const db = openV3Store(v3);
  const row = { grantId: "g_2123456789abcdef0123456789abcdef", ruleId: "r_rule-1", conversationId: "c_conv-2", turn: 1, step: 0,
    direction: "to_provider", destination: "api.openai.com/v1/responses", account: "dedicated Align key", model: "test-model",
    redactions: 0, outcome: "sent" } as const;
  recordTransfer(db, v3, row, Buffer.from("sent before v3 was turned off"), Date.now() - 31 * DAY);
  storedAt(v3, "sent before v3 was turned off", Date.now() - 31 * DAY);
  db.close();
  assert.equal(fs.existsSync(path.join(v3, "enabled")), false, "v3 is off");

  const d = await startDaemon({ home, env: { ...process.env, ALIGN_HOME: home }, workers: false, privateSocket: true, wake: null });
  try {
    const deadline = Date.now() + 10_000;
    while (transferBytes(v3, sha("sent before v3 was turned off")) !== null && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    assert.equal(transferBytes(v3, sha("sent before v3 was turned off")), null);
    assert.equal(fs.existsSync(path.join(v3, "enabled")), false, "the sweep does not turn v3 on");
  } finally {
    await d.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  // A daemon in a home where v3 was never set up still creates nothing.
  const fresh = fs.realpathSync(fs.mkdtempSync("/tmp/align-v3-tick-"));
  const empty = await startDaemon({ home: fresh, env: { ...process.env, ALIGN_HOME: fresh }, workers: false, privateSocket: true, wake: null });
  try {
    await new Promise(r => setTimeout(r, 200));
    assert.equal(fs.existsSync(path.join(fresh, "v3")), false);
  } finally {
    await empty.close();
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test("settings saved while the daemon runs, such as `align on --model`, apply from the next request", () => {
  delete process.env.ALIGN_V3;
  delete process.env.ALIGN_OPENAI_MODEL;
  process.env.ALIGN_V3_DOCKER = fakeDocker;
  const home = fs.mkdtempSync(path.join(scratch, "settings-"));
  const v3 = path.join(home, "v3");
  fs.mkdirSync(v3, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(v3, "config.json"), JSON.stringify({ model: "gpt-5.5" }), { mode: 0o600 });

  const first = v3Runtime(home);
  assert.equal(first.cfg.destination.model, "gpt-5.5");
  assert.equal(v3Runtime(home), first, "unchanged settings keep the runtime");
  const exitListeners = process.listenerCount("exit");

  fs.writeFileSync(path.join(v3, "config.json"), JSON.stringify({ model: "gpt-5", dailyMicros: 2_000_000 }), { mode: 0o600 });
  const second = v3Runtime(home);
  assert.equal(second.cfg.destination.model, "gpt-5");
  assert.deepEqual(second.cfg.prices, pricesFor("gpt-5"));
  assert.equal(second.cfg.limits.dailyMicros, 2_000_000);
  assert.equal(first.cfg.destination.model, "gpt-5.5", "work already running keeps the settings it started with");
  assert.equal(v3Runtime(home), second);
  // The store is shared, so a daemon whose settings change often does not gather open database handles or exit hooks.
  assert.equal(second.db, first.db, "the new runtime uses the same store");
  for (let i = 1; i <= 12; i++) {
    fs.writeFileSync(path.join(v3, "config.json"), JSON.stringify({ model: "gpt-5", dailyMicros: 2_000_000 + i }), { mode: 0o600 });
    assert.equal(v3Runtime(home).db, first.db);
  }
  assert.equal(process.listenerCount("exit"), exitListeners, "no exit hook is added per change");
});
