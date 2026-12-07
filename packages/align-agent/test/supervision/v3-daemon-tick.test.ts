// What the daemon does for v3 on its own, with nobody asking: follow `align v3 on` and `off`, and keep nothing past
// its time. The container runtime here is a stand-in script, so no container starts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { recordTransfer, transferBytes } from "../../src/supervision/v3/receipts.ts";
import { openV3Store } from "../../src/supervision/v3/store.ts";
import { startV3Runtime, stopV3Runtime } from "../../src/supervision/v3/tools.ts";
import { scratchDir } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-tick-");
const saved = { ALIGN_V3: process.env.ALIGN_V3, ALIGN_V3_DOCKER: process.env.ALIGN_V3_DOCKER };
const fakeDocker = path.join(scratch, "docker");
fs.writeFileSync(fakeDocker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
after(() => {
  stopV3Runtime();
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  fs.rmSync(scratch, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60_000;
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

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
