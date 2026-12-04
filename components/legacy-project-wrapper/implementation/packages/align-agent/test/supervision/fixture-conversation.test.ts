import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureConversationAdapter, type FixtureConversationCore } from "../../src/supervision/harness/fixture-conversation.ts";
import { SUPERVISOR_TOOL_NAMES } from "../../src/supervision/mcp/listed.ts";

const tool = "align_fixture_conversation";
const prepare = { action: "prepare", example: "empty_state_copy" };
const ask = { action: "request_confirmation" };
const start = { action: "start_review" };
const follow = (question: string) => ({ action: "follow_up", question });
const receipt = { action: "receipt" };
const pause = { action: "pause_handoffs" };
const resume = { action: "resume_handoffs" };
const held = { action: "request_held_confirmation" };
const withdraw = { action: "withdraw_handoff" };
const end = { action: "end_review" };

function setup(overrides: Partial<FixtureConversationCore> = {}) {
  const events: unknown[] = [];
  const core: FixtureConversationCore = {
    prepare(example) { events.push(example); return "prepared"; },
    requestConfirmation(target) { events.push(target); return "requested"; },
    runTurn(request) { events.push(request); return "confirmation_required"; },
    endReview() { events.push("end"); return "ended"; },
    pauseHandoffs() { events.push("pause"); return "unknown"; },
    resumeHandoffs() { events.push("resume"); return "resumed"; },
    withdrawHandoff() { events.push("withdraw"); return "withdrawn"; },
    ...overrides,
  };
  const adapter = createFixtureConversationAdapter({ optIn: true, core });
  assert.ok(adapter);
  const call = (args: unknown) => adapter.callTool(tool, args);
  const status = async (args: unknown) => (await call(args)).structuredContent.status;
  async function open() {
    assert.equal(await status(prepare), "prepared");
    assert.equal(await status(ask), "confirmation_requested");
  }
  return { core, adapter, events, call, status, open };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const pending = new Promise<T>((r) => { resolve = r; });
  return { pending, resolve };
}

test("explicit opt-in; fixture listing is separate and returns a fresh schema", () => {
  const { core, adapter, events } = setup();
  assert.equal(createFixtureConversationAdapter({ core }), undefined);
  assert.equal(createFixtureConversationAdapter({ optIn: false, core }), undefined);
  assert.equal(createFixtureConversationAdapter({ optIn: "true" as unknown as boolean, core }), undefined);
  const listing = adapter.listTools();
  assert.deepEqual(listing.tools.map(({ name }) => name), [tool]);
  listing.tools[0].inputSchema.oneOf.length = 0;
  assert.equal(adapter.listTools().tools[0].inputSchema.oneOf.length, 3);
  assert.equal(SUPERVISOR_TOOL_NAMES.length, 9);
  assert.ok(!SUPERVISOR_TOOL_NAMES.includes(tool));
  assert.deepEqual(events, []);
});

test("no arbitrary text, attachments, authority, extra parameters or caller-selected target", async () => {
  const { adapter, events, call } = setup();
  const invented = "GENERATED_PRIVATE_MARKER";
  const unknown = await adapter.callTool(invented, prepare);
  assert.equal(unknown.isError, true);
  assert.ok(!JSON.stringify(unknown).includes(invented));
  for (const args of [null, [prepare], "yes", { action: "approve" }, { ...prepare, path: invented },
    { ...prepare, source: invented }, { ...ask, proof: invented }, { ...start, grant: invented },
    { ...start, provider: invented }, { ...start, account: invented }, follow(invented),
    { ...receipt, include_content: true }, { action: "prepare", example: invented }]) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, "invalid_request");
    assert.ok(!JSON.stringify(result).includes(invented));
  }
  assert.deepEqual(events, []);
});

test("prepare and request do not authorize or dispatch; only core disposition advances a turn", async () => {
  const { events, call, status, core } = setup();
  assert.equal(await status(start), "review_unavailable");
  assert.equal(await status(ask), "confirmation_unavailable");
  const prepared = await call(prepare);
  assert.equal(prepared.structuredContent.status, "prepared");
  assert.match(prepared.content[0].text, /Nothing ran or was sent.*\nFrom:.*\nTo:.*\nScope:.*\nDestination:.*\nLimits:.*\nNext:/);
  assert.equal(await status(ask), "confirmation_requested");
  assert.equal(await status(ask), "confirmation_unavailable");
  assert.deepEqual(events, ["empty_state_copy", "review"]);
  assert.equal(await status(follow("returning_reader")), "turn_unavailable");
  assert.equal(await status(start), "confirmation_required");
  assert.deepEqual(events.at(-1), { example: "empty_state_copy", question: "initial", turn: 1 });
  assert.equal((await call(receipt)).structuredContent.receipt?.status, "staged");
  // Independent stub disposition is not a real or simulated attestation.
  core.runTurn = () => "result_used";
  assert.equal(await status(start), "result_used");
  assert.equal(await status(start), "turn_unavailable");
});

test("bounded distinct follow-ups and no rebinding, reset or future turn after end", async () => {
  const turns: unknown[] = [];
  const { open, call, status } = setup({ runTurn(request) { turns.push(request); return "result_used"; } });
  await open();
  assert.equal(await status(start), "result_used");
  assert.equal(await status(follow("returning_reader")), "result_used");
  assert.equal(await status(follow("returning_reader")), "turn_unavailable");
  assert.equal(await status(follow("next_action")), "result_used");
  assert.equal(await status(follow("next_action")), "turn_unavailable");
  assert.deepEqual(turns, ["initial", "returning_reader", "next_action"].map((question, i) => ({
    example: "empty_state_copy", question, turn: i + 1,
  })));
  const ended = await call(end);
  assert.equal(ended.structuredContent.status, "ended");
  assert.match(ended.content[0].text, /Runtime stop is not verified/);
  assert.equal(await status(prepare), "prepare_unavailable");
  assert.equal(await status(follow("returning_reader")), "review_unavailable");
});

test("blocked, pending and local-only return expose no result; fallback is authored checklist only", async () => {
  for (const outcome of ["awaiting_return", "result_discarded", "result_used"] as const) {
    const { open, call, status } = setup({ runTurn: () => outcome });
    await open();
    const result = await call(start);
    assert.equal(result.structuredContent.status, outcome);
    assert.ok(!Object.hasOwn(result.structuredContent, "result"));
    if (outcome !== "result_used") {
      assert.match(result.content[0].text, /generated example locally/);
      assert.match(result.structuredContent.localFallback ?? "", /not derived from the blocked result/);
      assert.equal(await status(follow("next_action")), "review_unavailable");
    } else {
      assert.match(result.content[0].text, /local use only/);
      assert.equal(result.structuredContent.localFallback, undefined);
    }
    const item = await call(receipt);
    assert.deepEqual(item.structuredContent.receipt, {
      scope: "generated_fixture", origin: "Generated harness conversation", reviewer: "Simulated Codex reviewer",
      destination: "Simulated provider, fixture account, fixture-only retention terms", turn: 1,
      status: outcome, dispatch: "simulated_send",
    });
    assert.match(item.content[0].text, /Turn: 1; status:/);
  }
});

test("ambiguous dispatch, unknown core values, and not-sent close without retry or leaked details", async () => {
  type Outcome = Awaited<ReturnType<FixtureConversationCore["runTurn"]>>;
  const privateText = "GENERATED_EXCEPTION_DETAIL";
  for (const [result, expected, dispatch] of [
    ["not_sent", "not_sent", "not_sent"],
    ["dispatch_unknown", "dispatch_unknown", "unknown"],
    ["throw", "dispatch_unknown", "unknown"],
    [{ status: "result_used", content: privateText }, "dispatch_unknown", "unknown"],
  ] as const) {
    let calls = 0;
    const { open, call, status } = setup({ runTurn() {
      calls++;
      if (result === "throw") throw new Error(privateText);
      return result as Outcome;
    } });
    await open();
    const output = await call(start);
    assert.equal(output.structuredContent.status, expected);
    assert.ok(!JSON.stringify(output).includes(privateText));
    assert.equal((await call(receipt)).structuredContent.receipt?.dispatch, dispatch);
    assert.equal(await status(start), "review_unavailable");
    assert.equal(await status(follow("next_action")), "review_unavailable");
    assert.equal(calls, 1);
  }
});

test("core can deny current scope on a follow-up without claiming a send", async () => {
  const { open, call, status } = setup({ runTurn: ({ turn }) => turn === 1 ? "result_used" : "scope_unavailable" });
  await open();
  await status(start);
  assert.equal(await status(follow("next_action")), "scope_unavailable");
  assert.equal((await call(receipt)).structuredContent.receipt?.turn, 1);
  assert.equal(await status(follow("returning_reader")), "review_unavailable");
});

test("Claude Web refuses before any core operation; there is no fallback import", async () => {
  const { events, call, status } = setup();
  const output = await call({ action: "prepare", example: "claude_web_note" });
  assert.equal(output.structuredContent.status, "unverified_origin");
  assert.match(output.content[0].text, /hasn't attached the conversation/);
  assert.equal(await status(receipt), "no_receipt");
  assert.equal(await status(start), "review_unavailable");
  assert.deepEqual(events, []);
});

test("pause blocks locally before shared evidence; resume never reopens, releases or replays old work", async () => {
  const { open, call, status, events, core } = setup();
  await open();
  const paused = await call(pause);
  assert.equal(paused.structuredContent.status, "pause_local");
  assert.match(paused.content[0].text, /Shared pause not confirmed/);
  assert.equal(await status(start), "review_unavailable");
  assert.equal(await status(held), "held");
  assert.equal(await status(withdraw), "withdrawn");
  const resumed = await call(resume);
  assert.equal(resumed.structuredContent.status, "resumed");
  assert.match(resumed.content[0].text, /deadlines.*fresh confirmation.*Nothing was released/);
  assert.equal(await status(start), "review_unavailable");
  core.requestConfirmation = () => "unavailable";
  assert.equal(await status(held), "confirmation_unavailable");
  assert.deepEqual(events, ["empty_state_copy", "review", "pause", "withdraw", "resume"]);
});

test("confirmed fixture pause and explicit held confirmation are distinct from release", async () => {
  const { call, status, events } = setup({ pauseHandoffs: () => "paused" });
  assert.equal(await status(pause), "paused");
  assert.equal(await status(resume), "resumed");
  const requested = await call(held);
  assert.equal(requested.structuredContent.status, "confirmation_requested");
  assert.match(requested.content[0].text, /does not clear the hold or release/);
  assert.deepEqual(events, ["resume", "held_handoff"]);
  assert.equal(await status(prepare), "prepared");
});

test("withdraw race and unconfirmed controls never claim recall, release or STOP", async () => {
  const { core, call, status } = setup({ withdrawHandoff: () => "too_late", endReview: () => "unknown", resumeHandoffs: () => "unknown" });
  assert.match((await call(withdraw)).content[0].text, /can't be recalled/);
  core.withdrawHandoff = () => "unknown";
  assert.equal(await status(withdraw), "withdrawal_unknown");
  assert.match((await call(end)).content[0].text, /revocation and runtime stop are not confirmed/);
  await status(pause);
  assert.equal(await status(resume), "resume_unknown");
  assert.equal(await status(held), "held");
});

test("one in-flight turn; local pause takes effect without claiming cancellation", async () => {
  const turn = deferred<"result_used">();
  let calls = 0;
  const { open, call, status } = setup({ runTurn() { calls++; return turn.pending; } });
  await open();
  const pending = call(start);
  assert.equal(await status(start), "busy");
  assert.equal(await status(pause), "pause_local");
  turn.resolve("result_used");
  assert.equal((await pending).structuredContent.status, "result_used");
  assert.equal(await status(resume), "resumed");
  assert.equal(await status(follow("next_action")), "review_unavailable");
  assert.equal(calls, 1);
});

test("a newer local pause wins against an overlapping resume response", async () => {
  const response = deferred<"resumed">();
  const { call, status } = setup({ resumeHandoffs: () => response.pending });
  await status(pause);
  const pending = call(resume);
  assert.equal(await status(pause), "pause_local");
  response.resolve("resumed");
  assert.equal((await pending).structuredContent.status, "pause_local");
  assert.equal(await status(prepare), "prepare_unavailable");
});

test("ending while a decision is requested cannot reopen the conversation", async () => {
  const confirmation = deferred<"requested">();
  const { call, status, events } = setup({ requestConfirmation: () => confirmation.pending });
  assert.equal(await status(prepare), "prepared");
  const pending = call(ask);
  assert.equal(await status(end), "end_unknown");
  confirmation.resolve("requested");
  assert.equal((await pending).structuredContent.status, "confirmation_requested_while_closed");
  assert.equal(await status(start), "review_unavailable");
  assert.deepEqual(events, ["empty_state_copy"]);
  assert.equal(await status(end), "ended");
});
