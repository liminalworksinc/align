// `align v3`: the one switch and the commands beside it, on a temporary Align home with a software approval key, an
// in-process provider and a stand-in container command. Every repository and every key here is synthetic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { review } from "../../src/supervision/v3/ask.ts";
import { change } from "../../src/supervision/v3/change.ts";
import { v3Command } from "../../src/supervision/v3/cli.ts";
import { MODEL_PREFERENCE, readOpenAIKey, v3EnabledAt } from "../../src/supervision/v3/config.ts";
import { currentEnrollment, listRules } from "../../src/supervision/v3/rules.ts";
import { createRuntime, helperBinaryPath, pause as pauseNow } from "../../src/supervision/v3/runtime.ts";
import { resumeStatement, turnOnStatement } from "../../src/supervision/v3/statement.ts";
import { mockTransport } from "../../src/supervision/v3/transport.ts";
import type { MockReply } from "../../src/supervision/v3/transport.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { Transport } from "../../src/supervision/v3/types.ts";
import { readRelayLink } from "../../src/supervision/v3/relay-host.ts";
import { lastWindow, sinceRequest } from "../../src/supervision/v3/window-time.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";
import { makeStack, scratchDir, stopStacks, syntheticRepo, textReply, toolReply } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-cli-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

// A synthetic key in the shape of a real one, assembled at run time.
const SYNTHETIC_KEY = "sk-" + "synthetic-" + "Qm7Xc2Vb9Nn4Lk6Jh1Gf3Ds5Aa8Pp0Oo";
const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";

// Stands in for the container command line: every query succeeds and reports nothing running.
const fakeDocker = path.join(scratch, "docker");
fs.writeFileSync(fakeDocker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

interface Setup {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly helper: ReturnType<typeof softwareHelper>;
  readonly transport: ReturnType<typeof mockTransport>;
  readonly replies: MockReply[];
  readonly out: string[];
  readonly err: string[];
  run(...argv: string[]): Promise<number>;
  /** Everything a command printed, to prove the key is never shown. */
  printed(): string;
}

function setup(more: NodeJS.ProcessEnv = {}): Setup {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "home-")));
  const env: NodeJS.ProcessEnv = { ...process.env, ALIGN_HOME: home, ALIGN_V3_DOCKER: fakeDocker, ...more };
  for (const name of ["ALIGN_V3", "ALIGN_OPENAI_MODEL", "ALIGN_OPENAI_MAX_USD_PER_DAY", "ALIGN_CONFIRM_HELPER_BINARY"]) if (!(name in more)) delete env[name];
  if (!("ALIGN_OPENAI_API_KEY" in more)) delete env.ALIGN_OPENAI_API_KEY;
  const helper = softwareHelper(Date.now);
  const replies: MockReply[] = [];
  const transport = mockTransport(() => replies.shift() ?? textReply("ok"));
  const out: string[] = [];
  const err: string[] = [];
  return {
    home, env, helper, transport, replies, out, err,
    run: (...argv) => v3Command(argv, env, { helper, transport, out: text => { out.push(text); }, err: text => { err.push(text); }, health: async () => null }),
    printed: () => [...out, ...err].join("\n"),
  };
}
const daemon = (s: Setup) => createRuntime({ env: s.env, helper: s.helper, transport: s.transport, recover: true, notify: () => {} });

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The workspace agent's hook, run as a coding app runs it. */
function runHook(args: string[], payload: unknown, env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE, "src", "hook.ts"), ...args], { env, cwd: PACKAGE });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", reject);
    child.on("close", code => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}
const unavailable: MockReply = { kind: "response", status: 404, body: JSON.stringify({ error: { code: "model_not_found" } }) };

test("on a clean home, `align v3 on` and one request give a review with no other setting", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  s.replies.push(unavailable); // the first model in the preference list is not available to this key

  assert.equal(await s.run("on"), 0, s.err.join("\n"));

  assert.equal(v3EnabledAt(s.home, s.env), true);
  const keyFile = path.join(s.home, "v3", "openai.key");
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), SYNTHETIC_KEY);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(s.home, "v3")).mode & 0o777, 0o700);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, "v3", "config.json"), "utf8")).model, MODEL_PREFERENCE[1]);
  assert.equal(s.transport.sent.length, 2, "one small check per model tried");
  for (const body of s.transport.sent) assert.ok(body.byteLength < 400, "the check carries no code");
  assert.equal(s.helper.enrollments.length, 1, "turning v3 on for the first time shows one window: the one that creates the approval key");
  assert.equal(s.helper.calls.length, 0, "and no other window");
  assert.match(s.out.join("\n"), new RegExp(`Align is on\\.\\n  Model: ${MODEL_PREFERENCE[1].replace(".", "\\.")}`));
  assert.match(s.out.join("\n"), /Retention: Not stored for training \(provider abuse-monitoring retention applies\)\./);
  assert.match(s.out.join("\n"), /Daily limit: \$5\.00/);
  assert.ok(!s.printed().includes(SYNTHETIC_KEY), "the key is never printed");

  // What the daemon then does with the first request from a coding app.
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push(textReply("add subtracts."));
  const result = await review(rt, { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review add." });
  assert.equal(result.review, "add subtracts.");
  assert.equal(result.model, MODEL_PREFERENCE[1]);
  assert.equal(s.helper.calls.length, 1, "the only window is the first-use one");

  // Running it again keeps the approval key, so the rule made above still stands. v3 is already on, so it asks nothing.
  const before = listRules(rt.db).length;
  assert.equal(await s.run("on"), 0);
  assert.equal(listRules(rt.db).length, before);
  assert.equal(s.helper.enrollments.length, 1);
  assert.equal(s.helper.calls.length, 1);

  // Each check of the key left this machine, so each is in the record: the one the provider turned down too.
  assert.equal(await s.run("receipt", "--json"), 0);
  type Row = { ruleId: string; grantId: string; conversationId: string; step: number; direction: string; destination: string; model: string; outcome: string; bytes: number; sha256: string; inputTokens: number | null };
  const checks = (JSON.parse(s.out.at(-1)!).items as Row[]).filter(item => item.ruleId === "setup").sort((a, b) => a.conversationId.localeCompare(b.conversationId) || a.step - b.step);
  assert.equal(checks.length, 3, "two from the first run and one from the second");
  assert.deepEqual(checks.map(item => [item.grantId, item.direction, item.destination, item.outcome]),
    Array.from({ length: 3 }, () => ["setup", "to_provider", "api.openai.com/v1/responses", "sent"]));
  assert.deepEqual(checks.slice(0, 2).map(item => [item.step, item.model]), [[0, MODEL_PREFERENCE[0]], [1, MODEL_PREFERENCE[1]]]);
  assert.equal(checks[0].conversationId, checks[1].conversationId);
  assert.match(checks[0].conversationId, /^setup_[a-z0-9]+$/);
  assert.deepEqual([checks[0].inputTokens, checks[1].inputTokens], [null, 100], "tokens are recorded when the provider reports them");
  assert.equal(await s.run("receipt", "--show", checks[0].sha256), 0);
  assert.equal(s.out.at(-1), s.transport.sent[0].toString("utf8"), "with the exact bytes that were sent");
  assert.match(s.out.at(-1)!, /Reply with the single word ok\./);
});

test("`align v3 on` stores and switches nothing until a person approves in the window", async () => {
  const keyFile = (s: Setup): string => path.join(s.home, "v3", "openai.key");
  const store = (s: Setup) => createRuntime({ env: s.env, helper: s.helper, transport: s.transport, notify: () => {} });

  // First time: the window that creates the approval key. Closed, timed out or not shown, it leaves nothing behind.
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  for (const [answer, said] of [["cancel", /You closed the window, so nothing was changed\./], ["timeout", /The window was not answered in time, so nothing was changed\./],
    ["unavailable", process.platform === "darwin" ? /The approval key could not be created on this Mac\./ : /The local software approval key could not be created\./]] as const) {
    s.helper.scriptEnroll(answer);
    assert.equal(await s.run("on"), 1, answer);
    assert.match(s.err.at(-1)!, said);
    assert.equal(v3EnabledAt(s.home, s.env), false, answer);
    assert.equal(fs.existsSync(keyFile(s)), false, "the provider key is not stored before the approval");
    assert.equal(currentEnrollment(store(s).db), null, answer);
    assert.equal(s.transport.sent.length, 0, "nothing is sent before the approval");
  }
  assert.equal(s.helper.enrollments.length, 3);
  assert.equal(await s.run("on"), 0, s.err.join("\n"));
  assert.equal(v3EnabledAt(s.home, s.env), true);
  assert.equal(s.helper.enrollments.length, 4);
  assert.equal(s.helper.calls.length, 0);
  assert.equal(currentEnrollment(store(s).db)?.deviceId, s.helper.deviceId);

  // Off, then on again: this Mac has its key, so the one window is signed by that key. Closed, v3 stays off and the
  // provider key that came with the command is not put in place of the stored one.
  assert.equal(await s.run("off"), 0);
  const other = SYNTHETIC_KEY.replace("Qm7", "Zz9");
  const otherFile = path.join(scratch, `other-key-${Date.now()}`);
  fs.writeFileSync(otherFile, `${other}\n`, { mode: 0o600 });
  const sent = s.transport.sent.length;
  s.helper.script("cancel");
  assert.equal(await s.run("on", "--key-file", otherFile), 1);
  assert.match(s.err.at(-1)!, /You closed the window, so nothing was changed\. Run `align on` again when you want it\./);
  assert.equal(v3EnabledAt(s.home, s.env), false);
  assert.equal(fs.readFileSync(keyFile(s), "utf8").trim(), SYNTHETIC_KEY);
  assert.equal(s.transport.sent.length, sent);
  const shown = s.helper.calls.at(-1)!;
  assert.equal(shown.kind, "resume");
  assert.deepEqual(shown.choices, ["always"]);
  assert.equal(shown.statement, turnOnStatement());
  s.helper.script("unavailable");
  assert.equal(await s.run("on"), 1);
  assert.match(s.err.at(-1)!, /The approval window could not be shown, or its answer could not be checked\. Nothing was changed\./);
  assert.match(s.err.at(-1)!, /`align off --forget-keys` followed by `align on` creates a new approval key\./);
  assert.equal(v3EnabledAt(s.home, s.env), false);

  // Approved: v3 is on, with the key that came with the command, and no new approval key was made.
  assert.equal(await s.run("on", "--key-file", otherFile), 0, s.err.join("\n"));
  assert.equal(v3EnabledAt(s.home, s.env), true);
  assert.equal(fs.readFileSync(keyFile(s), "utf8").trim(), other);
  assert.equal(s.helper.enrollments.length, 4);
  assert.equal(s.helper.calls.length, 3);
  assert.ok(!s.printed().includes(SYNTHETIC_KEY) && !s.printed().includes(other), "no key is ever printed");
});

test("no flag and no environment variable can point Align at another approval helper", async () => {
  const planted = path.join(scratch, "planted-helper");
  fs.writeFileSync(planted, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY, ALIGN_CONFIRM_HELPER_BINARY: planted });

  assert.equal(await s.run("on", "--helper", planted), 2);
  assert.match(s.err.at(-1)!, /Unexpected argument: --helper/);
  assert.equal(v3EnabledAt(s.home, s.env), false);
  assert.equal(s.helper.enrollments.length, 0);

  // The runtime the daemon builds looks in one place only: the copy `align v3 on` installed in the Align home.
  assert.equal(await s.run("on"), 0, s.err.join("\n"));
  const rt = createRuntime({ env: s.env, transport: s.transport, notify: () => {} });
  assert.equal(helperBinaryPath(rt.cfg), path.join(s.home, "v3", "bin", "align-confirm-helper"));
  assert.equal(helperBinaryPath.length, 1, "the environment is not an input");
  // With a software helper injected, as every test here does, nothing was installed, so the real helper is absent
  // and the runtime that looks for it can show no window. The planted program was never run.
  assert.equal(fs.existsSync(helperBinaryPath(rt.cfg)), false);
  assert.deepEqual(await rt.helper.decide(s.helper.enrollments[0]), { status: "unavailable" });
});

test("`align v3 on` leaves v3 off when the key is refused, the provider is unreachable or no model fits", async () => {
  const refused = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  refused.replies.push({ kind: "response", status: 401, body: "{}" });
  assert.equal(await refused.run("on"), 1);
  assert.match(refused.err.join("\n"), /OpenAI refused the key\./);
  assert.equal(v3EnabledAt(refused.home, refused.env), false);

  const down = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  down.replies.push({ kind: "never_connect" });
  assert.equal(await down.run("on"), 1);
  assert.match(down.err.join("\n"), /could not get an answer from api\.openai\.com/);
  assert.equal(v3EnabledAt(down.home, down.env), false);

  // The check of the key is recorded before it goes. With no record there is no send.
  const full = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  fs.mkdirSync(path.join(full.home, "v3"), { recursive: true });
  fs.writeFileSync(path.join(full.home, "v3", "blobs"), "a file where the folder for exact bytes belongs");
  assert.equal(await full.run("on"), 1);
  assert.match(full.err.join("\n"), /Align could not write its record of what is sent, so nothing was sent\./);
  assert.equal(full.transport.sent.length, 0);
  assert.equal(v3EnabledAt(full.home, full.env), false);

  const none = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  none.replies.push(unavailable);
  assert.equal(await none.run("on", "--model", "synthetic-model"), 1);
  assert.match(none.err.join("\n"), /This key cannot use the model synthetic-model\./);
  assert.equal(v3EnabledAt(none.home, none.env), false);
  assert.ok(!(refused.printed() + down.printed() + none.printed()).includes(SYNTHETIC_KEY));
});

test("a new key that fails its check never takes the place of the stored one, also while v3 is on", async () => {
  const s = setup();
  const keyFile = path.join(s.home, "v3", "openai.key");
  const first = path.join(scratch, `first-key-${Date.now()}`);
  fs.writeFileSync(first, `${SYNTHETIC_KEY}\n`, { mode: 0o600 });
  assert.equal(await s.run("on", "--key-file", first), 0, s.err.join("\n"));
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), SYNTHETIC_KEY);

  const other = SYNTHETIC_KEY.replace("Qm7", "Yy8");
  const second = path.join(scratch, `second-key-${Date.now()}`);
  fs.writeFileSync(second, `${other}\n`, { mode: 0o600 });
  const failures: [MockReply, string[], RegExp][] = [
    [{ kind: "response", status: 401, body: "{}" }, [], /OpenAI refused the key\./],
    [{ kind: "response", status: 429, body: "{}" }, [], /over its rate limit/],
    [{ kind: "never_connect" }, [], /could not get an answer from api\.openai\.com/],
    [unavailable, ["--model", "synthetic-model"], /This key cannot use the model synthetic-model\./],
  ];
  for (const [reply, more, said] of failures) {
    s.replies.push(reply);
    assert.equal(await s.run("on", "--key-file", second, ...more), 1, String(said));
    assert.match(s.err.at(-1)!, said);
    assert.equal(fs.readFileSync(keyFile, "utf8").trim(), SYNTHETIC_KEY, `the working key is kept: ${String(said)}`);
    assert.equal(v3EnabledAt(s.home, s.env), true, "v3 stays on with the key it had");
  }
  assert.equal(fs.readdirSync(path.join(s.home, "v3")).filter(name => name.startsWith("openai.key.")).length, 0, "no stray copy of a key");

  // A key that passes its check replaces the stored one.
  assert.equal(await s.run("on", "--key-file", second), 0, s.err.join("\n"));
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), other);
  assert.ok(!s.printed().includes(SYNTHETIC_KEY) && !s.printed().includes(other));
});

test("the key check sends with the key being set up, not the one already stored", async () => {
  const s = setup();
  const keyFile = path.join(s.home, "v3", "openai.key");
  const first = path.join(scratch, `stored-key-${Date.now()}`);
  fs.writeFileSync(first, `${SYNTHETIC_KEY}\n`, { mode: 0o600 });
  assert.equal(await s.run("on", "--key-file", first), 0, s.err.join("\n"));

  // The provider accepts only the stored key. A check sent with the stored key would pass and store the refused one.
  const sentWith: (string | null)[] = [];
  const checkTransport = (readKey: () => string | null): Transport => ({
    host: s.transport.host, path: s.transport.path,
    post: (body, options) => {
      const used = readKey();
      sentWith.push(used);
      return mockTransport(() => used === SYNTHETIC_KEY ? textReply("ok") : { kind: "response", status: 401, body: "{}" }).post(body, options);
    },
  });
  const run = (...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, checkTransport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); },
    health: async () => null,
  });
  const other = SYNTHETIC_KEY.replace("Qm7", "Zz9");
  const second = path.join(scratch, `refused-key-${Date.now()}`);
  fs.writeFileSync(second, `${other}\n`, { mode: 0o600 });
  assert.equal(await run("on", "--key-file", second), 1);
  assert.match(s.err.at(-1)!, /OpenAI refused the key\./);
  assert.deepEqual(sentWith, [other], "the check used the new key");
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), SYNTHETIC_KEY);

  // With no key given, the check uses the stored one.
  sentWith.length = 0;
  assert.equal(await run("on"), 0, s.err.join("\n"));
  assert.deepEqual(sentWith, [SYNTHETIC_KEY]);
  assert.ok(!s.printed().includes(SYNTHETIC_KEY) && !s.printed().includes(other));
});

test("on and status describe the hook by what it does in every mode, and say when no hook is installed", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  const workspaceHome = fs.mkdtempSync(path.join(scratch, "workspace-"));
  const run = (...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); },
    health: async () => ({ guardrails: false }), workspaceHome,
  });

  // The daemon runs without guardrails. The hook still refuses an agent started in a shell, so nothing says otherwise.
  assert.equal(await run("on"), 0, s.err.join("\n"));
  assert.doesNotMatch(s.out.at(-1)!, /nothing is blocked|observing only/);
  assert.match(s.out.at(-1)!, /No Align hook is installed for Claude Code or Codex/);
  assert.match(s.out.at(-1)!, /Run `align install`\./);
  assert.equal(await run("status", "--json"), 0);
  assert.equal(JSON.parse(s.out.at(-1)!).hook_installed, false);

  // With the hook installed, the line says what it does, whether or not the daemon enforces guardrails.
  fs.mkdirSync(path.join(workspaceHome, "bin", "current"), { recursive: true });
  fs.writeFileSync(path.join(workspaceHome, "bin", "current", "hook.js"), "// synthetic\n");
  assert.equal(await run("status"), 0);
  assert.match(s.out.at(-1)!, /The hook sends an agent that starts codex, claude, opencode or gemini in a shell to the Align tools/);
  assert.doesNotMatch(s.out.at(-1)!, /No Align hook is installed|nothing is blocked/);
  assert.equal(await run("status", "--json"), 0);
  assert.equal(JSON.parse(s.out.at(-1)!).hook_installed, true);
});

test("`align on` with its own supervision folder records it, so the workspace hook applies the gate without the variable", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "custom-")));
  const supervision = path.join(root, "data", "sup");
  const workspaceHome = path.join(root, ".align");
  fs.mkdirSync(workspaceHome, { recursive: true });
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY, ALIGN_HOME: supervision });
  const run = (...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); }, health: async () => null,
    workspaceHome,
  });
  assert.equal(await run("on"), 0, s.err.join("\n"));

  // The coding app was opened from the Dock: ALIGN_SUPERVISION_HOME is not in its environment.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, ALIGN_HOME: workspaceHome, ALIGN_NO_AUTOSTART: "1" };
  delete env.ALIGN_SUPERVISION_HOME;
  delete env.ALIGN_V3;
  const hook = (tool_name: string, tool_input: unknown) => runHook(["claude", "PreToolUse", "--post-tool-use"],
    { session_id: "synthetic-session", tool_use_id: "synthetic-call", cwd: root, tool_name, tool_input }, env);
  const decision = (out: string) => ((JSON.parse(out || "{}").hookSpecificOutput ?? {}) as Record<string, unknown>).permissionDecision;
  const launch = await hook("Bash", { command: "codex exec \"fix the bug\"" });
  assert.equal(decision(launch.stdout), "deny", launch.stderr);
  assert.equal(decision((await hook("Read", { file_path: path.join(supervision, "v3", "openai.key") })).stdout), "deny");
  assert.equal(decision((await hook("Bash", { command: "npm test" })).stdout), undefined);

  // The noted folder is removed later. The hook goes back to the default folder, where v3 is set up, and stays armed.
  fs.rmSync(supervision, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, ".align-local", "v3"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, ".align-local", "v3", "enabled"), "", { mode: 0o600 });
  const after = await hook("Bash", { command: "codex exec \"fix the bug\"" });
  assert.equal(decision(after.stdout), "deny", after.stderr);
});

test("status says what is in force and never shows a key; before setup it creates nothing", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  assert.equal(await s.run("status"), 0);
  assert.match(s.out.at(-1)!, /^Align is off\./);
  assert.deepEqual(fs.readdirSync(s.home), [], "asking for status creates no file");
  for (const command of ["pause", "resume", "sent", "receipt", "permissions", "revoke --all", "limit 3"]) {
    assert.equal(await s.run(...command.split(" ")), 1, command);
    assert.match(s.err.at(-1)!, /Align has not been turned on here\. Run `align on`\./);
  }
  assert.deepEqual(fs.readdirSync(s.home), []);

  assert.equal(await s.run("on", "--model", "synthetic-model"), 0);
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(rt, { harness: "claude-code", session: "s1", cwd: repo.root, prompt: "Review add." });

  assert.equal(await s.run("status", "--json"), 0);
  const report = JSON.parse(s.out.at(-1)!);
  assert.equal(report.on, true);
  assert.equal(report.model, "synthetic-model");
  assert.equal(report.price_known, false, "an unknown model is costed at the highest rate");
  assert.equal(report.daily_limit_usd, 5);
  assert.ok(report.spent_today_usd > 0);
  assert.equal(report.provider_key, true);
  assert.equal(report.approval_key, s.helper.deviceId);
  assert.deepEqual(report.rules.map((rule: { kind: string; folder: string; scope: string; returns_to: string[] }) =>
    [rule.kind, rule.folder, rule.scope, rule.returns_to]), [["repository", repo.root, "always", ["claude-code"]]]);
  assert.deepEqual(report.container, { runtime: true, image: true, stop_unconfirmed: null });
  assert.equal(report.last_window, null, "no window reported when it was shown");

  assert.equal(await s.run("status"), 0);
  assert.match(s.out.at(-1)!, new RegExp(`Saved permissions:\\n    ${repo.root.replaceAll("/", "\\/")}: always, results return to claude-code`));
  assert.match(s.out.at(-1)!, /Align is not running\./);
  assert.ok(!s.out.at(-1)!.includes("Last approval window"));
  assert.ok(!s.printed().includes(SYNTHETIC_KEY));
});

test("status says how long the last approval window took to come up, as the window program reported it", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  assert.equal(await s.run("on", "--model", "synthetic-model"), 0);
  const rt = daemon(s);
  const ask = (session: string) => ({ harness: "claude-code", session, cwd: syntheticRepo(scratch, { "src/app.ts": APP }).root, prompt: "Review add." });
  const lastWindowOf = async (): Promise<Record<string, unknown> | null> => {
    assert.equal(await s.run("status", "--json"), 0);
    return JSON.parse(s.out.at(-1)!).last_window;
  };
  // The window program says when it put its window in front and when it became the active program.
  const decide = s.helper.decide.bind(s.helper);
  let report: (askedAt: number) => { shownAt: number; activeAt: number | null } | undefined = () => undefined;
  s.helper.decide = async challenge => {
    const askedAt = Date.now();
    const outcome = await decide(challenge);
    const window = report(askedAt);
    return window ? { ...outcome, window } : outcome;
  };

  // Counted from the moment the window was asked for, when nothing says when the request began.
  report = askedAt => ({ shownAt: askedAt + 120, activeAt: askedAt + 150 });
  await review(rt, ask("s1"));
  let last = await lastWindowOf();
  assert.deepEqual([last?.kind, last?.since, last?.in_front_ms], ["repo_rule", "asked", (last?.shown_ms as number) + 30]);
  assert.ok((last?.shown_ms as number) >= 120 && (last?.shown_ms as number) < 2_000, JSON.stringify(last));
  assert.equal(await s.run("status"), 0);
  assert.match(s.out.at(-1)!, new RegExp(`\\n  Last approval window: shown ${last?.shown_ms} ms after it was asked for, in front after ${last?.in_front_ms} ms\\.\\n`));

  // Counted from the tool call when there was one: the time the person waited after asking.
  report = askedAt => ({ shownAt: askedAt + 120, activeAt: null });
  await sinceRequest(Date.now() - 300, () => review(rt, ask("s2")));
  last = await lastWindowOf();
  assert.deepEqual([last?.kind, last?.since, last?.in_front_ms], ["repo_rule", "request", null]);
  assert.ok((last?.shown_ms as number) >= 420 && (last?.shown_ms as number) < 3_000, JSON.stringify(last));
  assert.equal(await s.run("status"), 0);
  assert.match(s.out.at(-1)!, new RegExp(`\\n  Last approval window: shown ${last?.shown_ms} ms after the request\\.\\n`));

  // A time that cannot be right is not kept: the earlier figure stays. Neither is one for a window that reported none.
  const kept = last;
  for (const wrong of [(askedAt: number) => ({ shownAt: askedAt - 60_000, activeAt: null }), (askedAt: number) => ({ shownAt: askedAt + 3_600_000, activeAt: null }), () => undefined]) {
    report = wrong;
    await review(rt, ask(`s${Math.random()}`));
    assert.deepEqual(await lastWindowOf(), kept);
  }
  // In front at a time that cannot be right: when it was shown is kept, and nothing is said about the rest.
  report = askedAt => ({ shownAt: askedAt + 80, activeAt: askedAt - 5_000 });
  await review(rt, ask("s3"));
  last = await lastWindowOf();
  assert.deepEqual([last?.since, last?.in_front_ms], ["asked", null]);

  // What is kept is read with care: anything else in its place reads as nothing.
  for (const junk of ["{", "[]", "null", JSON.stringify({ ...kept, kind: "other" }), JSON.stringify({ ...kept, shown_ms: -1 }), JSON.stringify({ ...kept, since: "boot" })]) {
    rt.db.prepare("UPDATE v3_meta SET value = ? WHERE key = 'last_window'").run(junk);
    assert.equal(lastWindow(rt.db), null, junk);
    assert.equal(await lastWindowOf(), null, junk);
  }
});

test("pause stops requests at once and resume allows them again", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  await s.run("on");
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const ask = { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review add." };
  await review(rt, ask);

  assert.equal(await s.run("pause"), 0);
  const sent = s.transport.sent.length;
  await assert.rejects(review(rt, ask), (err: unknown) => err instanceof V3Refusal && err.code === "paused");
  assert.equal(s.transport.sent.length, sent, "nothing is sent while paused");
  assert.equal(await s.run("status", "--json"), 0);
  assert.equal(JSON.parse(s.out.at(-1)!).paused, true);

  // Resuming takes the person at the Mac: a window, signed for this pause. Closed or unanswered, Align stays paused.
  const windows = s.helper.calls.length;
  for (const [answer, said] of [["cancel", /You closed the window, so nothing was changed\. Run `align resume` again when you want it\./],
    ["timeout", /The window was not answered in time, so nothing was changed\./], ["unavailable", /The approval window could not be shown/]] as const) {
    s.helper.script(answer);
    assert.equal(await s.run("resume"), 1, answer);
    assert.match(s.err.at(-1)!, said);
    await assert.rejects(review(rt, ask), (err: unknown) => err instanceof V3Refusal && err.code === "paused");
  }
  assert.equal(s.helper.calls.length, windows + 3);
  assert.equal(s.helper.calls.at(-1)!.kind, "resume");
  assert.equal(s.helper.calls.at(-1)!.statement, resumeStatement());
  assert.deepEqual(s.helper.calls.at(-1)!.choices, ["always"]);
  assert.equal(s.transport.sent.length, sent);

  // Paused again while the window is open: the approval was for the earlier pause, so Align stays paused.
  const original = s.helper.decide.bind(s.helper);
  s.helper.decide = async challenge => {
    fs.writeFileSync(path.join(s.home, "v3", "paused"), "2030-01-01T00:00:00.000Z\n", { mode: 0o600 });
    return original(challenge);
  };
  assert.equal(await s.run("resume"), 1);
  assert.match(s.err.at(-1)!, /Align was paused again while the window was open, so it stays paused\. Run `align resume` again\./);
  s.helper.decide = original;
  await assert.rejects(review(rt, ask), (err: unknown) => err instanceof V3Refusal && err.code === "paused");

  assert.equal(await s.run("resume"), 0);
  assert.match(s.out.at(-1)!, /^Resumed\. New requests are allowed\./);
  assert.equal((await review(rt, ask)).status, "done");
  // Not paused: nothing to approve, so no window.
  const after = s.helper.calls.length;
  assert.equal(await s.run("resume"), 0);
  assert.match(s.out.at(-1)!, /^Align is not paused\./);
  assert.equal(s.helper.calls.length, after);
  // A pause made by any process counts the same, and it is still the window that ends it.
  pauseNow(rt.cfg, s.env);
  s.helper.script("cancel");
  assert.equal(await s.run("resume"), 1);
  assert.equal(rt.paused(), true);
  assert.equal(await s.run("resume"), 0);
  assert.equal(rt.paused(), false);
});

test("receipt lists what left this machine and prints the exact bytes of one transfer", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  await s.run("on");
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const before = s.transport.sent.length;
  const result = await review(rt, { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review add." });

  assert.equal(await s.run("receipt"), 0);
  const listing = s.out.at(-1)!;
  // The three transfers cost less than a cent. Two decimals would print that as $0.00, so it is printed in full.
  assert.match(listing, /^3 transfers, \d+ bytes, 0 secrets removed, \$0\.00\d*[1-9]\./, "the check of the key, the request and the review returned");
  assert.match(listing, /sent to api\.openai\.com\/v1\/responses \(.+\)  \d+ bytes  0 removed  sent  \$0\.00\d*[1-9]  /);
  assert.doesNotMatch(listing, /\$0\.00[ .]/, "nothing that was paid for reads as free");
  assert.match(listing, /returned to harness:antigravity  \d+ bytes  0 removed  sent/);

  assert.equal(await s.run("receipt", "--conversation", result.receipt, "--json"), 0);
  const items = JSON.parse(s.out.at(-1)!).items as { direction: string; sha256: string }[];
  const sentRow = items.find(item => item.direction === "to_provider")!;
  assert.equal(await s.run("receipt", "--show", sentRow.sha256), 0);
  assert.equal(s.out.at(-1), s.transport.sent[before].toString("utf8"), "the stored bytes are the bytes that were sent");
  assert.equal(await s.run("receipt", "--show", "0".repeat(64)), 1);
  assert.equal(await s.run("receipt", "--since", "soon"), 2);
});

test("revoke ends one repository's rule, and the next request shows the window again", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  await s.run("on");
  const rt = daemon(s);
  const one = syntheticRepo(scratch, { "src/app.ts": APP });
  const two = syntheticRepo(scratch, { "src/other.ts": "export const other = 1;\n" });
  await review(rt, { harness: "antigravity", session: "s1", cwd: one.root, prompt: "Review." });
  await review(rt, { harness: "antigravity", session: "s1", cwd: two.root, prompt: "Review." });
  assert.equal(s.helper.calls.length, 2);

  assert.equal(await s.run("revoke", `${one.root}/src`), 0, "any folder of the repository names it");
  assert.match(s.out.at(-1)!, /Ended 1 saved permission\./);
  await review(rt, { harness: "antigravity", session: "s2", cwd: two.root, prompt: "Review." });
  assert.equal(s.helper.calls.length, 2, "the other repository's rule still stands");
  await review(rt, { harness: "antigravity", session: "s2", cwd: one.root, prompt: "Review." });
  assert.equal(s.helper.calls.length, 3);

  assert.equal(await s.run("revoke", one.root), 0);
  assert.equal(await s.run("revoke", one.root), 0);
  assert.match(s.out.at(-1)!, /There was no saved permission to end\./);
  assert.equal(await s.run("revoke"), 2);
  assert.equal(await s.run("revoke", scratch), 1, "a folder that is not a repository is refused with a reason");
});

test("lowering the daily limit needs no window, raising it needs one, and both apply to a running daemon at once", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  await s.run("on", "--model", "synthetic-model"); // costed at the highest rate, so one request reserves a few dollars
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const ask = { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review add." };
  await review(rt, ask);
  const windows = s.helper.calls.length;

  assert.equal(await s.run("limit", "0.01"), 0);
  assert.equal(s.helper.calls.length, windows, "lowering shows no window");
  s.helper.script("cancel"); // the daemon's own raise window for this one request
  await assert.rejects(review(rt, ask), (err: unknown) => err instanceof V3Refusal && err.code === "spend_cap_reached");

  s.helper.script("cancel");
  assert.equal(await s.run("limit", "50"), 1);
  assert.match(s.err.at(-1)!, /The limit was not raised/);
  assert.equal(await s.run("limit", "50"), 0);
  assert.deepEqual(s.helper.calls.at(-1)!.kind, "raise_limit");
  assert.match(s.helper.calls.at(-1)!.statement, /Limit now: \$0\.01\.\nNew limit: \$50\.00\.\nThe new limit applies every day until you change it\./);
  assert.equal((await review(rt, ask)).status, "done");
  assert.equal(await s.run("limit", "lots"), 2);

  // Every raise takes the window, also to an amount below one approved before.
  const before = s.helper.calls.length;
  assert.equal(await s.run("limit", "20"), 0);
  assert.equal(s.helper.calls.length, before, "lowering shows no window");
  s.helper.script("cancel");
  assert.equal(await s.run("limit", "30"), 1);
  assert.match(s.helper.calls.at(-1)!.statement, /Limit now: \$20\.00\.\nNew limit: \$30\.00\./);
  assert.equal(await s.run("status", "--json"), 0);
  assert.equal(JSON.parse(s.out.at(-1)!).daily_limit_usd, 20);
  assert.equal(await s.run("limit", "30"), 0);
  assert.equal(s.helper.calls.length, before + 2);
  assert.equal(await s.run("status", "--json"), 0);
  assert.equal(JSON.parse(s.out.at(-1)!).daily_limit_usd, 30);
});

test("the environment and the settings file can lower the daily limit and never raise it", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY, ALIGN_OPENAI_MAX_USD_PER_DAY: "500" });
  assert.equal(await s.run("on", "--model", "synthetic-model"), 0);
  const limitNow = async (): Promise<number> => {
    assert.equal(await s.run("status", "--json"), 0);
    return JSON.parse(s.out.at(-1)!).daily_limit_usd as number;
  };
  assert.equal(await limitNow(), 5, "an environment variable asking for more changes nothing");
  const settings = path.join(s.home, "v3", "config.json");
  const saved = JSON.parse(fs.readFileSync(settings, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(settings, JSON.stringify({ ...saved, dailyMicros: 900_000_000 }), { mode: 0o600 });
  delete s.env.ALIGN_OPENAI_MAX_USD_PER_DAY;
  assert.equal(await limitNow(), 5, "nor does the settings file");
  fs.writeFileSync(settings, JSON.stringify({ ...saved, dailyMicros: 2_000_000 }), { mode: 0o600 });
  assert.equal(await limitNow(), 2, "it can ask for less");
  s.env.ALIGN_OPENAI_MAX_USD_PER_DAY = "1";
  assert.equal(await limitNow(), 1, "and so can the environment");
  assert.equal(s.helper.calls.filter(call => call.kind === "raise_limit").length, 0);
  // The window still raises it, to exactly what it showed.
  assert.equal(await s.run("limit", "8"), 0);
  assert.match(s.helper.calls.at(-1)!.statement, /Limit now: \$1\.00\.\nNew limit: \$8\.00\./);
  assert.equal(await limitNow(), 8);
});

test("undo from the terminal reverses the last applied change", async () => {
  const stack = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  stack.replies.push(toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }), textReply("Fixed."));
  await change(stack.rt, { harness: "antigravity", session: "s1", cwd: repo.root, instruction: "Fix add." });
  assert.notEqual(repo.read("src/app.ts"), APP);

  const out: string[] = [];
  const env = { ...process.env, ALIGN_HOME: path.dirname(stack.home), ALIGN_V3_DOCKER: fakeDocker };
  const code = await v3Command(["undo", "--cwd", `${repo.root}/src`], env, { helper: stack.helper, transport: stack.transport, out: text => { out.push(text); }, err: () => {} });
  assert.equal(code, 0);
  assert.match(out.join("\n"), /Restored 1 file\.\n  src\/app\.ts/);
  assert.equal(repo.read("src/app.ts"), APP);
});

test("undo from the terminal names each file it left as it is, and why", async () => {
  const stack = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  stack.replies.push(toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }), textReply("Fixed."));
  await change(stack.rt, { harness: "antigravity", session: "s1", cwd: repo.root, instruction: "Fix add." });
  repo.write("src/app.ts", `${repo.read("src/app.ts")}// edited by the person\n`);

  const out: string[] = [];
  const env = { ...process.env, ALIGN_HOME: path.dirname(stack.home), ALIGN_V3_DOCKER: fakeDocker };
  assert.equal(await v3Command(["undo", "--cwd", repo.root], env, { helper: stack.helper, transport: stack.transport, out: text => { out.push(text); }, err: () => {} }), 0);
  const printed = out.join("\n");
  assert.doesNotMatch(printed, /\[object Object\]/);
  assert.match(printed, /Restored 0 files\.\nLeft as they are:\n  src\/app\.ts: it was edited after Align wrote it/);
  assert.match(repo.read("src/app.ts"), /edited by the person/);
});

test("off ends every rule and the tools, keeps the record, and can forget the keys", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  await s.run("on");
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const ask = { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review add." };
  await review(rt, ask);

  assert.equal(await s.run("off"), 0);
  assert.equal(v3EnabledAt(s.home, s.env), false);
  assert.match(s.out.at(-1)!, /Align is off\.\n  Saved permissions ended: 1\n  No container is running\./);
  assert.equal(listRules(rt.db).length, 0);
  assert.equal(await s.run("receipt"), 0);
  assert.match(s.out.at(-1)!, /^3 transfers/, "the record of what was sent is kept");
  assert.ok(fs.existsSync(path.join(s.home, "v3", "openai.key")));

  // On again: the same approval key, one window to turn it on, and a new decision per repository.
  assert.equal(await s.run("on"), 0);
  assert.deepEqual(s.helper.calls.map(call => call.kind), ["repo_rule", "resume"]);
  assert.equal(s.helper.enrollments.length, 1);
  await review(rt, ask);
  assert.deepEqual(s.helper.calls.map(call => call.kind), ["repo_rule", "resume", "repo_rule"]);

  assert.equal(await s.run("off", "--forget-keys"), 0);
  assert.equal(fs.existsSync(path.join(s.home, "v3", "openai.key")), false);
  assert.equal(fs.existsSync(path.join(s.home, "v3", "confirm")), false);
  assert.equal(await s.run("status", "--json"), 0);
  const report = JSON.parse(s.out.at(-1)!);
  assert.equal(report.on, false);
  assert.equal(report.approval_key, null);
  assert.ok(!s.printed().includes(SYNTHETIC_KEY));
});

test("help and mistakes", async () => {
  const s = setup();
  assert.equal(await s.run("help"), 0);
  assert.match(s.out.at(-1)!, /^usage: align <command>/);
  assert.equal(await s.run("launch"), 2);
  assert.equal(await s.run("status", "--loud"), 2);
  assert.equal(await s.run("on", "--model"), 2);
  assert.deepEqual(fs.readdirSync(s.home), []);
});

// ---- Requests between people ---------------------------------------------------------------------------------------

/** A synthetic paired agent home for one person, and the stand-in Align server that knows them. */
function signedIn(): { server: FakeRelayServer; workspaceHome: string } {
  const server = new FakeRelayServer(() => Date.now());
  server.addUser("u_ann", "Ann Lee", "ann@example.invalid");
  server.addUser("u_bo", "Bo Chen", "bo@example.invalid");
  server.addWorkspace("ws_team", "Team", ["u_ann", "u_bo"]);
  server.addDevice("d_ann", "u_ann", ["ws_team"]);
  const workspaceHome = fs.mkdtempSync(path.join(scratch, "paired-"));
  const user = { id: "u_ann", name: "Ann Lee", email: "ann@example.invalid" };
  fs.writeFileSync(path.join(workspaceHome, "credentials.json"), JSON.stringify({
    server_url: "https://align.test", device_id: "d_ann", access_token: null, access_expires_at: null, refresh_token: "synthetic-refresh-token", user,
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(workspaceHome, "me.json"), JSON.stringify({
    user, device: { id: "d_ann", name: "Synthetic Mac" }, workspaces: [{ id: "ws_team", name: "Team", role: "member" }], default_workspace: "ws_team",
  }), { mode: 0o600 });
  return { server, workspaceHome };
}

test("`align v3 on` sets up requests between people when this Mac is signed in, and `off` ends them on the server too", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  const { server, workspaceHome } = signedIn();
  const run = (...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); }, health: async () => null,
    workspaceHome, relayWire: server.wire("d_ann"),
  });

  // The first time, the approval key is new to the account: its owner confirms it in a browser.
  assert.equal(await run("on"), 0, s.err.join("\n"));
  const first = s.out.at(-1)!;
  assert.match(first, /Requests between people: one step left\. Open https:\/\/align\.test\/app\/approval-key\?code=[A-Z]{4}-[A-Z]{4} in your browser and confirm the code [A-Z]{4}-[A-Z]{4}\./);
  assert.deepEqual(readRelayLink(path.join(s.home, "v3")), { workspaceHome });
  assert.equal(JSON.stringify(fs.readdirSync(path.join(s.home, "v3"))).includes("credentials"), false, "no credential is copied into the Align home");
  server.browser("u_ann").confirmKey(/code ([A-Z]{4}-[A-Z]{4})\./.exec(first)![1]);

  assert.equal(await run("on"), 0);
  assert.match(s.out.at(-1)!, /Requests between people: on for ann@example\.invalid at https:\/\/align\.test\./);
  assert.equal(server.accounts.get("ws_team|u_ann")!.opted_in, true);
  assert.equal(s.helper.calls.length, 0, "setting this up shows no approval window");

  assert.equal(await run("status"), 0);
  assert.match(s.out.at(-1)!, /Requests between people: 0 unread, 0 waiting for you, 0 on their way, 0 held\./);
  assert.equal(await run("requests"), 0);
  assert.match(s.out.at(-1)!, /^Nobody has sent you a request\.\nYou have not sent a request\.\nYou have no saved permission for a person yet\./);
  assert.equal(await run("inbox"), 0);
  assert.match(s.out.at(-1)!, /^Nobody has sent you a request\.\nYou have not sent a request\.\nYou have no saved permission for a person yet\./);
  assert.equal(await run("approve", "rq_missing"), 1);
  assert.equal(await run("drafts", "bo@example.invalid", "on"), 1, "there is no rule for that person yet");
  assert.equal(await run("revoke", "--person", "bo@example.invalid"), 1);

  // Pause and resume reach the server at once.
  assert.equal(await run("pause"), 0);
  assert.equal(server.accounts.get("ws_team|u_ann")!.held, true);
  assert.equal(await run("resume"), 0);
  assert.equal(server.accounts.get("ws_team|u_ann")!.held, false);

  assert.equal(await run("off"), 0);
  assert.match(s.out.at(-1)!, /Requests between people are off, and each person's saved permission was ended on the Align server too\./);
  assert.equal(server.accounts.get("ws_team|u_ann")!.opted_in, false);
  assert.equal(readRelayLink(path.join(s.home, "v3")), null);
  assert.equal(await run("requests"), 1);
  assert.match(s.err.at(-1)!, /Requests between people are not set up on this Mac\./);
});

test("`align on` without a sign-in, with --no-requests, or with a server that does not offer requests still turns Align on", async () => {
  const plain = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  assert.equal(await plain.run("on"), 0);
  assert.match(plain.out.at(-1)!, /Requests between people: off\. `align on` turns them on once this Mac is signed in with `align login`\./);
  assert.equal(readRelayLink(path.join(plain.home, "v3")), null);

  const { server, workspaceHome } = signedIn();
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  const run = (...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); }, health: async () => null,
    workspaceHome, relayWire: server.wire("d_ann"),
  });
  assert.equal(await run("on", "--no-requests"), 0);
  assert.match(s.out.at(-1)!, /Requests between people: off, as asked\./);
  assert.equal(server.calls.length, 0, "the Align server was not called");

  server.on = false; // the server has requests switched off
  assert.equal(await run("on"), 0);
  assert.match(s.out.at(-1)!, /Align is on\./);
  assert.match(s.out.at(-1)!, /Requests between people: not on yet\. /);
  assert.equal(v3EnabledAt(s.home, s.env), true);
  assert.equal(readRelayLink(path.join(s.home, "v3")), null, "the daemon is not left polling a server that does not offer requests");
});

test("authority-widening and destructive v3 commands require a person at an interactive terminal", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  const { server, workspaceHome } = signedIn();
  const runAs = (personPresent: boolean, ...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); },
    health: async () => null, workspaceHome, relayWire: server.wire("d_ann"), personPresent,
  });

  // Without a person present, `align v3 on` is refused before touching disk or opening any window.
  assert.equal(await runAs(false, "on"), 1);
  assert.match(s.err.at(-1)!, /can only be run by a person/);
  assert.equal(v3EnabledAt(s.home, s.env), false);
  assert.equal(s.helper.enrollments.length, 0);

  // Set up as a person first, then test all protected commands with personPresent: false.
  assert.equal(await runAs(true, "on"), 0);
  assert.equal(await runAs(false, "pause"), 0, "pausing is narrowing and allowed");
  const blocked: string[][] = [
    ["resume"],
    ["limit", "10"],
    ["approve", "rq_synthetic"],
    ["drafts", "bo@example.invalid", "on"],
    ["off", "--forget-keys"],
  ];
  for (const argv of blocked) {
    assert.equal(await runAs(false, ...argv), 1, argv.join(" "));
    assert.match(s.err.at(-1)!, /can only be run by a person/, argv.join(" "));
  }
  assert.equal(fs.existsSync(path.join(s.home, "v3", "openai.key")), true, "keys were not wiped");
  assert.equal(v3EnabledAt(s.home, s.env), true, "off --forget-keys did not touch enabled marker when refused");
  // Plain `off` (without --forget-keys) is narrowing and allowed.
  assert.equal(await runAs(false, "off"), 0);
  assert.equal(v3EnabledAt(s.home, s.env), false);
});

test("`align v3 off` tears down local switch, rules, containers and relay link BEFORE any remote server call", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  const { server, workspaceHome } = signedIn();
  const baseWire = server.wire("d_ann");
  let sawStateDuringRemoteCall: { enabled: boolean; relayLink: unknown; liveRules: number } | null = null;
  const spyingWire: typeof baseWire = {
    call: async (method, reqPath, body) => {
      const raw = typeof body === "string" ? body : JSON.stringify(body ?? "");
      if (raw.includes('"opted_in":false')) {
        const rt = createRuntime({ env: s.env, helper: s.helper, transport: s.transport, notify: () => {} });
        sawStateDuringRemoteCall = {
          enabled: v3EnabledAt(s.home, s.env),
          relayLink: readRelayLink(path.join(s.home, "v3")),
          liveRules: listRules(rt.db).length,
        };
        throw new Error("simulated server timeout");
      }
      return baseWire.call(method, reqPath, body);
    },
  };
  const run = (...argv: string[]) => v3Command(argv, s.env, {
    helper: s.helper, transport: s.transport, out: text => { s.out.push(text); }, err: text => { s.err.push(text); },
    health: async () => null, workspaceHome, relayWire: spyingWire,
  });

  assert.equal(await run("on"), 0);
  server.browser("u_ann").confirmKey(/code ([A-Z]{4}-[A-Z]{4})\./.exec(s.out.at(-1)!)![1]);
  assert.equal(await run("on"), 0);
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(rt, { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review." });
  assert.equal(listRules(rt.db).length, 1);

  assert.equal(await run("off"), 0);
  assert.deepEqual(sawStateDuringRemoteCall, { enabled: false, relayLink: null, liveRules: 0 },
    "local switch, relay link and local rules were all torn down before the remote call began");
  assert.equal(server.accounts.get("ws_team|u_ann")!.opted_in, true, "simulated server failure did not reach remote opt-out");
  assert.equal(v3EnabledAt(s.home, s.env), false);
  assert.equal(readRelayLink(path.join(s.home, "v3")), null);
  assert.equal(listRules(rt.db).length, 0);
});

test("readOpenAIKey refuses symlinks and group/world-readable key files", () => {
  const dir = fs.mkdtempSync(path.join(scratch, "key-check-"));
  const v3 = path.join(dir, "v3");
  fs.mkdirSync(v3, { mode: 0o700 });
  const env = { ...process.env };
  delete env.ALIGN_OPENAI_API_KEY;

  const realTarget = path.join(dir, "outside.key");
  fs.writeFileSync(realTarget, `${SYNTHETIC_KEY}\n`, { mode: 0o600 });
  const keyPath = path.join(v3, "openai.key");
  fs.symlinkSync(realTarget, keyPath);
  assert.equal(readOpenAIKey(v3, env), null, "symlinked openai.key is refused (O_NOFOLLOW)");
  fs.unlinkSync(keyPath);

  fs.writeFileSync(keyPath, `${SYNTHETIC_KEY}\n`, { mode: 0o644 });
  fs.chmodSync(keyPath, 0o644);
  assert.equal(readOpenAIKey(v3, env), null, "world-readable openai.key is refused");

  fs.chmodSync(keyPath, 0o600);
  assert.equal(readOpenAIKey(v3, env), SYNTHETIC_KEY, "private regular openai.key is read");
});

test("`permissions`, `permissions remove`, and `sent` work as promoted verbs alongside legacy aliases", async () => {
  const s = setup({ ALIGN_OPENAI_API_KEY: SYNTHETIC_KEY });
  await s.run("on");
  const rt = daemon(s);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });

  assert.equal(await s.run("permissions"), 0);
  assert.match(s.out.at(-1)!, /^No saved permissions yet\./);

  await review(rt, { harness: "antigravity", session: "s1", cwd: repo.root, prompt: "Review." });
  assert.equal(await s.run("permissions"), 0);
  assert.match(s.out.at(-1)!, new RegExp(`Repositories:\\n  ${repo.root.replaceAll("/", "\\/")}: always, results return to antigravity`));
  assert.equal(await s.run("permissions", "--json"), 0);
  const parsed = JSON.parse(s.out.at(-1)!) as { repositories: { folder: string }[]; people: unknown[] };
  assert.equal(parsed.repositories.length, 1);
  assert.equal(parsed.repositories[0].folder, repo.root);

  assert.equal(await s.run("sent"), 0);
  assert.match(s.out.at(-1)!, /^3 transfers,/);
  assert.match(s.out.at(-1)!, /`align sent --show <sha256>`/);

  assert.equal(await s.run("permissions", "remove", repo.root), 0);
  assert.match(s.out.at(-1)!, /Ended 1 saved permission\./);
  assert.equal(await s.run("permissions"), 0);
  assert.match(s.out.at(-1)!, /^No saved permissions yet\./);
});

test("top-level CLI dispatches promoted verbs and keeps `align v3` alias and `align status` intact", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli.ts");
  const root = fs.mkdtempSync(path.join(scratch, "top-cli-"));
  const env = { ...process.env, HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: path.join(root, ".align-local") };
  const runCli = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 15_000 });

  // Help shows promoted unversioned commands.
  const help = runCli("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /align on /);
  assert.match(help.stdout, /align sent /);
  assert.match(help.stdout, /align permissions /);
  assert.match(help.stdout, /align inbox /);

  // Per-command help works for promoted verbs.
  assert.match(runCli("sent", "--help").stdout, /align sent /);
  assert.match(runCli("permissions", "--help").stdout, /align permissions /);

  // Top-level promoted verbs route to v3Command without touching workspace ~/.align.
  const sent = runCli("sent");
  assert.equal(sent.status, 1);
  assert.match(sent.stderr, /Align has not been turned on here\. Run `align on`\./);
  assert.equal(fs.existsSync(path.join(root, ".align")), false);

  const perms = runCli("permissions");
  assert.equal(perms.status, 1);
  assert.match(perms.stderr, /Align has not been turned on here\. Run `align on`\./);

  const off = runCli("off");
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /^Align is off\./);

  // Backwards-compatible `align v3 status` still routes to v3Command.
  const v3Status = runCli("v3", "status");
  assert.equal(v3Status.status, 0, v3Status.stderr);
  assert.match(v3Status.stdout, /^Align is off\. Run `align on`\./);

  // Existing top-level `align status` stays intact (workspace agent status, not v3).
  const status = runCli("status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Identity:\s+signed out/);
});
