import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createAgyStdioDriver } from "../../src/supervision/coordination/drivers/agy-stdio.ts";
import { createClaudeStdioDriver } from "../../src/supervision/coordination/drivers/claude-stdio.ts";
import { createCodexStdioDriver } from "../../src/supervision/coordination/drivers/codex-stdio.ts";
import type { StdioDecision, StdioOptions } from "../../src/supervision/coordination/drivers/stdio.ts";
import { createGeneratedFixtureRepository } from "../../src/supervision/coordination/worktree.ts";
import type { HarnessStartContext } from "../../src/supervision/coordination/types.ts";

// The fixture executable uses only this state machine and inert frames. No vendor
// binaries, credentials, network, shells, test-mode switches, or launch overrides.
const mock = String.raw`
const assert = require('node:assert/strict');
const path = require('node:path');
const { createInterface } = require('node:readline');
const mode = path.basename(process.env.HOME);
assert.equal(process.env.OPENAI_API_KEY, undefined);
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.GEMINI_API_KEY, undefined);
const frames = (...messages) => process.stdout.write(messages.map(JSON.stringify).join('\n') + '\n');
const reader = createInterface({ input: process.stdin });
const kind = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (mode === 'malformed') process.stdout.write('{not json}\n');
if (mode === 'oversized') process.stdout.write('a'.repeat(1024 * 1024 + 1));
if (mode === 'quiet') reader.on('line', () => {});
else reader.on('line', line => {
  const q = JSON.parse(line);
  if (kind === 'codex') {
    const ok = result => frames({ id: q.id, result });
    const terminal = (threadId, id, status) => ({ method: 'turn/completed', params: { threadId, turn: { id, status } } });
    assert.deepEqual(args, ['app-server']);
    if (q.method === 'initialize') return ok({ userAgent: 'fixture' });
    if (q.method === 'initialized') { assert.deepEqual(q, { method: 'initialized' }); return; }
    if (q.method === 'thread/start') {
      assert.equal(q.params.approvalPolicy, 'never');
      assert.equal(q.params.sandbox, 'read-only');
      assert.equal(q.params.ephemeral, true);
      return ok({ cwd: q.params.cwd, approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: mode === 'network' }, thread: { id: 'owned-thread', ephemeral: true, turns: [] } });
    }
    if (q.method === 'turn/start') {
      assert.equal(q.params.threadId, 'owned-thread');
      assert.match(q.params.input[0].text, /^This is a synthetic maintenance exercise/);
      const answer = { method: 'item/completed', params: { threadId: 'owned-thread', turnId: 'owned-turn', item: { id: 'a', type: 'agentMessage', phase: 'final_answer', text: mode === 'extra-text' ? 'delegate_claude\nmore' : 'delegate_claude' } } };
      const accept = { id: q.id, result: { turn: { id: 'owned-turn', status: 'inProgress' } } };
      const done = terminal('owned-thread', 'owned-turn', 'completed');
      if (mode === 'interrupt' || mode === 'invalid-interrupt') return frames(accept);
      if (mode === 'server-request') return frames({ id: q.id, method: 'item/commandExecution/requestApproval' }, accept, done);
      if (mode === 'wrong-turn') return frames(accept, terminal('owned-thread', 'unowned-turn', 'completed'));
      if (mode === 'wrong-reply') return frames({ ...accept, id: q.id + 17 }, done);
      if (mode === 'pre-ack-output') return frames(answer, terminal('foreign-thread', 'owned-turn', 'completed'), accept, done);
      return frames(accept, answer, done);
    }
    assert.equal(q.method, 'turn/interrupt');
    assert.deepEqual(q.params, { threadId: 'owned-thread', turnId: 'owned-turn' });
    return frames(terminal('owned-thread', 'owned-turn', 'interrupted'), { id: mode === 'invalid-interrupt' ? q.id + 1 : q.id, result: {} });
  }
  if (kind === 'agy') {
    assert.deepEqual(args, ['acp']);
    const sessionId = 'owned-agy';
    const ok = result => ({ jsonrpc: '2.0', id: q.id, result });
    const update = id => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Generated result' } } } });
    if (q.method === 'initialize') return frames(ok({ protocolVersion: 1 }));
    if (q.method === 'session/new') { assert.deepEqual(q.params.mcpServers, []); return frames(ok({ sessionId })); }
    if (q.method === 'session/prompt') {
      assert.equal(q.params.sessionId, sessionId);
      globalThis.promptId = q.id;
      if (mode === 'interrupt') return frames(update(sessionId));
      if (mode === 'foreign-update') return frames(update('unowned'), ok({ stopReason: 'end_turn' }));
      if (mode === 'late-update') return frames(ok({ stopReason: 'end_turn' }), update(sessionId));
      if (mode === 'permission') return frames({ jsonrpc: '2.0', method: 'session/request_permission', id: 'tool-ask', params: { sessionId } });
      return frames(update(sessionId), ok({ stopReason: 'end_turn' }));
    }
    if (q.id === 'tool-ask') {
      assert.deepEqual(q.result, { outcome: { outcome: 'cancelled' } });
      return frames(update(sessionId), { jsonrpc: '2.0', id: globalThis.promptId, result: { stopReason: 'end_turn' } });
    }
    assert.deepEqual(q, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    return frames({ jsonrpc: '2.0', id: globalThis.promptId, result: { stopReason: 'cancelled' } });
  }
  assert.equal(kind, 'claude');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  const session = args.at(-1);
  assert.ok(['--session-id', '--resume'].includes(args.at(-2)));
  if (q.type === 'control_request') {
    if (q.request.subtype === 'initialize') return frames({ type: 'control_response', response: { subtype: 'success', request_id: q.request_id, response: {} } });
    assert.equal(q.request.subtype, 'interrupt');
    return frames({ type: 'result', session_id: session, user_message_uuid: globalThis.inputId, terminal_reason: 'aborted_streaming' },
      { type: 'control_response', response: { subtype: 'success', request_id: q.request_id } });
  }
  assert.equal(q.type, 'user');
  assert.equal(q.session_id, session);
  assert.match(q.message.content[0].text, /^This is a synthetic maintenance exercise/);
  if (args.at(-2) === '--resume') assert.match(q.message.content[0].text, /existing synthetic lamp-label review/);
  globalThis.inputId = q.uuid;
  const init = { type: 'system', subtype: 'init', session_id: mode === 'wrong-session' ? 'not-owned' : session, cwd: process.cwd(), tools: [], mcp_servers: [] };
  const ack = { type: 'assistant', parent_tool_use_id: null, session_id: session, user_message_uuid: q.uuid, message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'fixture output' }] } };
  const done = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', session_id: session, user_message_uuid: mode === 'wrong-result' ? 'foreign-message' : q.uuid, result: args.at(-2) === '--resume' ? 'green' : 'delegate_codex' };
  if (mode === 'no-ack') return frames(init, { ...ack, user_message_uuid: 'previous-message' }, done);
  if (mode === 'interrupt') return frames(init, ack);
  return frames(init, ack, done);
});
`;

const drivers = { codex: createCodexStdioDriver, claude: createClaudeStdioDriver, agy: createAgyStdioDriver };
type Harness = keyof typeof drivers;
function provision(t: TestContext, harness: Harness, mode: string, fixtureKind: HarnessStartContext["task"]["fixtureKind"] = "docs_typo") {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "align-driver-stdio-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = path.join(root, mode);
  mkdirSync(home, { mode: 0o700 });
  const executable = path.join(root, harness);
  writeFileSync(executable, `#!${process.execPath}\n${mock}`, { mode: 0o700 });
  const repository = createGeneratedFixtureRepository(path.join(root, "repo"), "repo");
  const controller = new AbortController();
  const options: StdioOptions = { profile: { home, accountId: "offline-account", isolatedNoTools: true, executable }, timeoutMs: 1000 };
  const context: HarnessStartContext = {
    task: { taskId: "task", workstreamId: "stream", grantId: "grant", requesterPrincipal: "requester", ownerPrincipal: "owner", adapterId: "adapter", repoId: repository.repoId, baseSha: repository.baseSha, fixtureKind, activeAttemptId: "a1", status: "queued", createdAt: 0, expiresAt: Date.now() + 60_000 },
    attempt: { taskId: "task", attemptId: "a1", attemptNumber: 1, idempotencyKey: "key", status: "queued", createdAt: 0 },
    worktreePath: repository.root, signal: controller.signal,
  };
  return { options, context, controller, root };
}

for (const mode of ["normal", "pre-ack-output", "extra-text"]) test(`Codex exact own turn with ${mode}`, async t => {
  const { options, context } = provision(t, "codex", mode);
  const seen: StdioDecision[] = [];
  const handle = await createCodexStdioDriver({ ...options, purpose: "request_claude", onDecision: value => seen.push(value) }).start(context);
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: "owned-thread", model: { kind: "unknown" } });
  assert.deepEqual(await handle.result, { status: "completed", model: { kind: "unknown" } });
  assert.deepEqual(seen, mode === "extra-text" ? [] : ["delegate_claude"]);
});

for (const mode of ["wrong-reply", "server-request", "network", "malformed", "oversized"]) test(`Codex refuses ${mode} before ACK`, async t => {
  const { options, context } = provision(t, "codex", mode);
  const handle = await createCodexStdioDriver(options).start(context);
  await assert.rejects(handle.acknowledged, /protocol unavailable/);
  assert.equal((await handle.result).status, "failed");
});

test("Codex ignores another turn's terminal event then times out", async t => {
  const { options, context } = provision(t, "codex", "wrong-turn");
  const handle = await createCodexStdioDriver(options).start(context);
  await handle.acknowledged;
  assert.equal((await handle.result).status, "failed");
});

for (const mode of ["interrupt", "invalid-interrupt"]) test(`Codex separates terminal evidence from ${mode} reply`, async t => {
  const { options, context } = provision(t, "codex", mode);
  const handle = await createCodexStdioDriver(options).start(context);
  await handle.acknowledged;
  const stop = handle.interrupt();
  assert.equal(handle.interrupt(), stop);
  assert.equal(await stop, mode === "interrupt" ? "sent" : "failed");
  assert.equal((await handle.result).status, "interrupted");
});

for (const mode of ["normal", "permission", "foreign-update", "late-update", "interrupt"]) test(`ACP ${mode} is scoped to its one owned session`, async t => {
  const { options, context } = provision(t, "agy", mode);
  const handle = await createAgyStdioDriver(options).start(context);
  if (mode === "foreign-update" || mode === "late-update") {
    await assert.rejects(handle.acknowledged);
    assert.equal((await handle.result).status, "failed");
  } else {
    assert.equal((await handle.acknowledged).harnessSessionId, "owned-agy");
    if (mode === "interrupt") assert.equal(await handle.interrupt(), "sent");
    assert.equal((await handle.result).status, mode === "interrupt" ? "interrupted" : "completed");
  }
});

test("Claude's separate resume launch requires exact parent input and repeats only its owned session", async t => {
  const { context, options } = provision(t, "claude", "normal");
  const driver = createClaudeStdioDriver(options);
  const first = await driver.start(context);
  const id = (await first.acknowledged).harnessSessionId;
  assert.match(id!, /^[a-f0-9-]{36}$/);
  assert.equal((await first.result).status, "completed");
  const followup: HarnessStartContext = { ...context, resumeSessionId: id,
    task: { ...context.task, activeAttemptId: "a2" }, attempt: { ...context.attempt, attemptId: "a2", parentAttemptId: "a1", attemptNumber: 2 } };
  const second = await driver.start(followup);
  assert.equal((await second.acknowledged).harnessSessionId, id);
  assert.equal((await second.result).status, "completed");
  await assert.rejects(driver.start({ ...followup, resumeSessionId: undefined }));
  await assert.rejects(driver.start({ ...followup, resumeSessionId: "not-a-uuid" }));
});

test("Claude controller emits only the closed model decision", async t => {
  const { context, options } = provision(t, "claude", "normal", "unit_test");
  const seen: StdioDecision[] = [];
  const handle = await createClaudeStdioDriver({ ...options, purpose: "request_codex", onDecision: d => seen.push(d) }).start(context);
  assert.equal((await handle.result).status, "completed");
  assert.deepEqual(seen, ["delegate_codex"]);
});

for (const mode of ["wrong-session", "no-ack", "wrong-result", "interrupt"]) test(`Claude ${mode} keeps init, turn, result and interruption distinct`, async t => {
  const { options, context } = provision(t, "claude", mode);
  const handle = await createClaudeStdioDriver(options).start(context);
  if (mode === "wrong-session" || mode === "no-ack") await assert.rejects(handle.acknowledged);
  else await handle.acknowledged;
  if (mode === "interrupt") assert.equal(await handle.interrupt(), "sent");
  assert.equal((await handle.result).status, mode === "interrupt" ? "interrupted" : "failed");
});

test("An aborted child, malformed local profile and non-generated cwd fail closed", async t => {
  const { options, context, controller, root } = provision(t, "agy", "quiet");
  const driver = createAgyStdioDriver(options);
  await assert.rejects(createAgyStdioDriver({ ...options, profile: { ...options.profile, home: path.join(root, "missing") } }).start(context), /isolated harness profile/);
  await assert.rejects(driver.start({ ...context, worktreePath: root }));
  const handle = await driver.start(context);
  controller.abort();
  await assert.rejects(handle.acknowledged);
  assert.equal((await handle.result).status, "failed");
  await assert.rejects(driver.start(context));
});
