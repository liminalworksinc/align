// An approval the background service has no terminal to ask in, answered with `align approve` in the person's own
// terminal. The service here is the real runtime with the real software-key helper, in an environment where it may not
// open a terminal. The person's terminal is a double: no test opens /dev/tty, a window or a network connection.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { openDb } from "../../src/supervision/db/open.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import { v3Command } from "../../src/supervision/v3/cli.ts";
import { OPENAI_HOST, OPENAI_PATH, TEST_MODEL } from "../../src/supervision/v3/config.ts";
import { enroll, listRules } from "../../src/supervision/v3/rules.ts";
import { createRuntime, softwareKeyPath } from "../../src/supervision/v3/runtime.ts";
import type { V3Runtime } from "../../src/supervision/v3/runtime.ts";
import { contentNonce } from "../../src/supervision/v3/statement.ts";
import { bumpPolicyRev, policyRev } from "../../src/supervision/v3/store.ts";
import { setV3RuntimeForTests } from "../../src/supervision/v3/tools.ts";
import { mockTransport } from "../../src/supervision/v3/transport.ts";
import type { MockTransport } from "../../src/supervision/v3/transport.ts";
import { ttySoftwareHelper } from "../../src/supervision/v3/tty-helper.ts";
import { scratchDir, syntheticRepo, textReply } from "./v3-support/stack.ts";
import type { SyntheticRepo } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-handoff-");
const saved = { ALIGN_V3: process.env.ALIGN_V3, ALIGN_HOME: process.env.ALIGN_HOME };
afterEach(() => {
  setV3RuntimeForTests(null);
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
});
after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const CODE = "K7M-4QP";
const PASSPHRASE = "synthetic passphrase";
const PERSON_ENV: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

type Reply = { isError?: boolean; out: Record<string, any>; text: string };
interface Service {
  readonly home: string; readonly waiting: string; readonly rt: V3Runtime; readonly transport: MockTransport; readonly repo: SyntheticRepo;
  readonly clock: { skewMs: number };
  call(name: string, args: object): Promise<Reply>;
  /** Run `align ...` where a person types `lines` into the approval, after `meanwhile` while they read it. */
  person(argv: string[], lines?: (string | null)[], meanwhile?: () => Promise<unknown>): Promise<{ code: number; printed: string; shown: string }>;
}

function terminal(keyPath: string, now: () => number, lines: (string | null)[], shown: string[], meanwhile?: () => Promise<unknown>) {
  const queue = [...lines];
  const readLine = async (): Promise<string | null> => {
    const first = meanwhile;
    meanwhile = undefined;
    await first?.();
    return queue.shift() ?? null;
  };
  return ttySoftwareHelper({
    keyPath, now, env: PERSON_ENV, generateCode: () => CODE,
    openTty: () => ({ isTTY: true, write: text => { shown.push(text); }, readLine, close: () => {} }),
  });
}

async function service(): Promise<Service> {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "home-")));
  // The mark of a coding app keeps this service from opening the terminal the tests run in, as a service has none.
  const env: NodeJS.ProcessEnv = { ...PERSON_ENV, ALIGN_HOME: home, ALIGN_V3: "1", ALIGN_OPENAI_MODEL: TEST_MODEL, CLAUDECODE: "1" };
  const personEnv = { ...env };
  delete personEnv.CLAUDECODE;
  process.env.ALIGN_HOME = home;
  process.env.ALIGN_V3 = "1";
  const clock = { skewMs: 0 };
  const now = (): number => Date.now() + clock.skewMs;
  let keyId: () => string | null = () => null;
  const transport = mockTransport(() => textReply("add subtracts."), { host: OPENAI_HOST, path: OPENAI_PATH, keyId: () => keyId() ?? "no-key" });
  const first = createRuntime({ env, now, transport, notify: () => {} });
  fs.writeFileSync(path.join(first.cfg.home, "openai.key"), "synthetic-provider-key-000000\n", { mode: 0o600 });
  const made = await enroll(first.db, first.cfg, terminal(softwareKeyPath(first.cfg), now, [`always ${CODE}`, PASSPHRASE], []));
  assert.equal(typeof made, "object");
  const rt = createRuntime({ env, now, transport, recover: true, notify: () => {}, terminalHandoff: true });
  keyId = rt.keyId;
  setV3RuntimeForTests(rt);
  const db = openDb(path.join(home, "align.db"));
  const rpc = (id: number, method: string, params: object) => ({ jsonrpc: "2.0" as const, id, method, params });
  const opened = await handleRpc(db, null, null, rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } }));
  return {
    home, rt, transport, clock, waiting: path.join(rt.cfg.home, "confirm", "waiting"),
    repo: syntheticRepo(scratch, { "src/app.ts": "export const add = (a: number, b: number): number => a - b;\n" }),
    call: async (name, args) => {
      const { response } = await handleRpc(db, null, opened.newSession!, rpc(2, "tools/call", { name, arguments: args }), Date.now(), "supervisor", null, false, null);
      const result = (response as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> } }).result;
      return { isError: result.isError, out: result.structuredContent ?? {}, text: result.content[0].text };
    },
    person: async (argv, lines = [], meanwhile) => {
      const printed: string[] = [], shown: string[] = [];
      const print = (text: string): void => { printed.push(text); };
      const code = await v3Command(argv, personEnv, {
        helper: terminal(softwareKeyPath(rt.cfg), now, lines, shown, meanwhile), now, transport, out: print, err: print, health: async () => null,
      });
      return { code, printed: printed.join("\n"), shown: shown.join("") };
    },
  };
}
const files = (s: Service): string[] => { try { return fs.readdirSync(s.waiting).sort(); } catch { return []; } };
const ask = (s: Service): Promise<Reply> => s.call("align_review", { prompt: "Review add.", cwd: s.repo.root, wait_sec: 40 });

test("a service without a terminal waits, and `align approve` in the person's terminal shows, signs and hands over the approval", async () => {
  const s = await service();
  const started = Date.now();
  const asked = await ask(s);
  assert.equal(asked.out.status, "running", asked.text);
  assert.ok(Date.now() - started < 20_000, "the caller hears of the approval while there is time to give it");
  const id = asked.out.approval_needed as string;
  assert.match(id, /^ap_[0-9a-f]{12}$/);
  assert.match(asked.out.message, new RegExp(`align approve ${id}`));
  assert.equal(s.transport.sent.length, 0, "nothing is sent while the approval waits");

  assert.equal(fs.statSync(s.waiting).mode & 0o777, 0o700);
  assert.deepEqual(files(s), [`${id}.json`]);
  assert.equal(fs.statSync(path.join(s.waiting, `${id}.json`)).mode & 0o777, 0o600);
  const { challenge } = JSON.parse(fs.readFileSync(path.join(s.waiting, `${id}.json`), "utf8")) as { challenge: { statement: string } };

  const listed = await s.person(["approve"]);
  assert.equal(listed.code, 0, listed.printed);
  assert.match(listed.printed, new RegExp(`align approve ${id} .*seconds left`));

  const answered = await s.person(["approve", id], [`always ${CODE}`, PASSPHRASE]);
  assert.equal(answered.code, 0, answered.printed);
  for (const line of challenge.statement.split("\n")) assert.ok(answered.shown.includes(line), `the person saw: ${line}`);
  assert.ok(answered.shown.includes("passphrase"), "the passphrase is asked for in that terminal");
  assert.ok(!answered.printed.includes(PASSPHRASE));

  const done = await s.call("align_wait", { handle: asked.out.handle, wait_sec: 20 });
  assert.match(JSON.stringify(done.out), /add subtracts\./, done.text);
  assert.equal(s.transport.sent.length, 1);
  assert.equal(listRules(s.rt.db).filter(rule => rule.kind === "repo").length, 1);
  assert.deepEqual(files(s), [], "nothing is left to answer or to use again");

  const again = await s.person(["approve", id], [`always ${CODE}`, PASSPHRASE]);
  assert.equal(again.code, 1);
  assert.equal(again.shown, "", "a used approval is not shown again");
});

test("a coding app's shell cannot answer a waiting approval, and an answer the approval key did not sign approves nothing", async () => {
  const s = await service();
  const asked = await ask(s);
  const id = asked.out.approval_needed as string;
  assert.ok(id, asked.text);
  const file = path.join(s.waiting, `${id}.json`);

  const env: NodeJS.ProcessEnv = { ...PERSON_ENV, ALIGN_HOME: s.home, ALIGN_V3: "1", CURSOR_AGENT: "1" };
  const said: string[] = [];
  assert.equal(await v3Command(["approve", id], env, { out: t => said.push(t), err: t => said.push(t), health: async () => null }), 1);
  assert.match(said.join("\n"), /only be run by a person in their own terminal/);

  // Another key signs the right challenge.
  const { challenge } = JSON.parse(fs.readFileSync(file, "utf8"));
  const other = path.join(s.home, "other.key");
  const enrolling = { ...challenge, kind: "enroll", choices: ["always"] };
  assert.equal((await terminal(other, Date.now, [`always ${CODE}`, "p"], []).enroll(enrolling)).status, "enrolled");
  const forged = await terminal(other, Date.now, [`always ${CODE}`, "p"], []).decide(challenge);
  assert.equal(forged.status, "decided");
  fs.writeFileSync(path.join(s.waiting, `${id}.answer`),
    JSON.stringify({ v: 1, challenge_id: challenge.id, outcome: "decided", decision: (forged as { decision: object }).decision }), { mode: 0o600 });

  const done = await s.call("align_wait", { handle: asked.out.handle, wait_sec: 20 });
  assert.match(done.text, /could not be verified, so nothing was sent/);
  assert.equal(s.transport.sent.length, 0);
  assert.deepEqual(listRules(s.rt.db), []);
  assert.deepEqual(files(s), []);
});

test("a waiting approval whose text or policy changed is not shown", async () => {
  const s = await service();
  const id = (await ask(s)).out.approval_needed as string;
  assert.ok(id);
  const file = path.join(s.waiting, `${id}.json`);
  const original = fs.readFileSync(file, "utf8");
  const refused = async (why: string): Promise<void> => {
    const result = await s.person(["approve", id], [`always ${CODE}`, PASSPHRASE]);
    assert.equal(result.code, 1, why);
    assert.equal(result.shown, "", why);
    assert.match(result.printed, /No approval with that id is waiting/);
  };
  const changed = JSON.parse(original);
  changed.challenge.statement = "Repository: something harmless";
  fs.writeFileSync(file, JSON.stringify(changed));
  await refused("another statement");
  fs.writeFileSync(file, original);
  fs.chmodSync(file, 0o644);
  await refused("a file others can read");
  fs.chmodSync(file, 0o600);
  fs.renameSync(file, `${file}.real`);
  fs.symlinkSync(`${file}.real`, file);
  await refused("a link");
  fs.unlinkSync(file);
  fs.renameSync(`${file}.real`, file);
  const before = policyRev(s.rt.db);
  bumpPolicyRev(s.rt.db);
  assert.notEqual(policyRev(s.rt.db), before);
  await refused("the rules changed since it was asked");
  s.clock.skewMs = 121_000; // ends the wait
});

test("exact content that was changed or removed in the waiting file is not shown, and an answer to it approves nothing", async () => {
  const s = await service();
  const asked = await ask(s);
  const id = asked.out.approval_needed as string;
  assert.ok(id, asked.text);
  const file = path.join(s.waiting, `${id}.json`);
  const original = fs.readFileSync(file, "utf8");
  type Held = { salt: string; nonce: string; detail?: string };
  const forge = (c: Held, detail: string | undefined): void => {
    if (detail === undefined) delete c.detail; else c.detail = detail;
    c.nonce = contentNonce(c.salt, detail);
  };
  const alterations: [string, (c: Held) => void][] = [
    ["other text", c => { c.detail = "something harmless"; }],
    ["no text", c => { delete c.detail; }],
    ["other text with a nonce made to match", c => { forge(c, "something harmless"); }],
  ];
  let last: Record<string, any> = {};
  for (const [why, alter] of alterations) {
    const held = JSON.parse(original);
    assert.ok(held.challenge.detail.length > 0, "the request itself can be viewed");
    alter(held.challenge);
    last = held.challenge;
    fs.writeFileSync(file, JSON.stringify(held));
    const answered = await s.person(["approve", id], [`always ${CODE}`, PASSPHRASE]);
    assert.equal(answered.code, 1, why);
    assert.equal(answered.shown, "", why);
    assert.match(answered.printed, /No approval with that id is waiting/, why);
  }
  // Even an answer that the person's own key signed over the forged text is not an answer to what the service asked.
  const signed = await terminal(softwareKeyPath(s.rt.cfg), Date.now, [`always ${CODE}`, PASSPHRASE], []).decide(last as Parameters<ReturnType<typeof terminal>["decide"]>[0]);
  assert.equal(signed.status, "decided");
  fs.writeFileSync(path.join(s.waiting, `${id}.answer`),
    JSON.stringify({ v: 1, challenge_id: last.id, outcome: "decided", decision: (signed as { decision: object }).decision }), { mode: 0o600 });
  const done = await s.call("align_wait", { handle: asked.out.handle, wait_sec: 20 });
  assert.match(done.text, /could not be verified, so nothing was sent/);
  assert.equal(s.transport.sent.length, 0);
  assert.deepEqual(listRules(s.rt.db), []);
});

test("an approval answered in one terminal is over in another, which does not say that nothing was sent", async () => {
  for (const typed of [["cancel"], [`always ${CODE}`, PASSPHRASE]]) {
    const s = await service();
    const asked = await ask(s);
    const id = asked.out.approval_needed as string;
    assert.ok(id, asked.text);
    const late = await s.person(["approve", id], typed, async () => {
      const first = await s.person(["approve", id], [`always ${CODE}`, PASSPHRASE]);
      assert.equal(first.code, 0, first.printed);
      await s.call("align_wait", { handle: asked.out.handle, wait_sec: 20 });
    });
    assert.equal(s.transport.sent.length, 1, "the first answer counted");
    assert.equal(late.code, 1, late.printed);
    assert.match(late.printed, /no longer waited when your answer arrived, so this answer changed nothing/);
    assert.doesNotMatch(late.printed, /[Nn]othing was (?:sent|approved)/);
  }
});

test("cancelling in the terminal, or not answering in two minutes, approves nothing", async () => {
  const s = await service();
  const asked = await ask(s);
  const id = asked.out.approval_needed as string;
  assert.ok(id, asked.text);
  const cancelled = await s.person(["approve", id], ["cancel"]);
  assert.equal(cancelled.code, 0, cancelled.printed);
  assert.match(cancelled.printed, /Not approved/);
  const done = await s.call("align_wait", { handle: asked.out.handle, wait_sec: 20 });
  assert.equal(done.out.status === "running", false, done.text);

  const late = await ask(s);
  assert.ok(late.out.approval_needed, late.text);
  s.clock.skewMs = 121_000;
  const ended = await s.call("align_wait", { handle: late.out.handle, wait_sec: 20 });
  assert.notEqual(ended.out.status, "running", ended.text);
  assert.equal((await s.person(["approve", late.out.approval_needed], [`always ${CODE}`, PASSPHRASE])).code, 1);
  assert.equal(s.transport.sent.length, 0);
  assert.deepEqual(listRules(s.rt.db), []);
  assert.deepEqual(files(s), []);
});

test("the software key never prompts in a shell with a coding app's mark", async () => {
  const home = fs.mkdtempSync(path.join(scratch, "marks-"));
  const now = Date.now();
  const salt = "0".repeat(32);
  const challenge = { v: 1, id: `ch_${"0".repeat(64)}`, nonce: contentNonce(salt, undefined), salt, kind: "enroll", issuedAt: now, expiresAt: now + 120_000, policyRev: 1,
    statement: "x", statementSha256: "x", choices: ["always"] } as Parameters<ReturnType<typeof terminal>["enroll"]>[0];
  for (const mark of ["CLAUDECODE", "CODEX_SANDBOX", "CURSOR_AGENT", "GEMINI_CLI", "OPENCODE", "ANTIGRAVITY_AGENT"]) {
    let opened = false;
    const helper = ttySoftwareHelper({
      keyPath: path.join(home, "k"), now: () => now, env: { ...PERSON_ENV, [mark]: "1" }, openTty: () => { opened = true; return null; },
    });
    assert.equal((await helper.enroll({ ...challenge, statementSha256: (await import("node:crypto")).createHash("sha256").update("x").digest("hex") })).status, "unavailable");
    assert.equal(opened, false, `${mark}: the terminal was not opened`);
  }
});
