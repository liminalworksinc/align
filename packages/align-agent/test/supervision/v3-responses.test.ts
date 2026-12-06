import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantText, buildRequestBody, functionOutput, parseResponse, userText } from "../../src/supervision/v3/responses.ts";
import type { FunctionTool, RequestSpec } from "../../src/supervision/v3/responses.ts";

const spec: RequestSpec = { model: "gpt-test", instructions: "Be brief.", input: [userText("hi")], maxOutputTokens: 64 };
const tool: FunctionTool = {
  name: "read_file", description: "Read a file.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const plainBytes = '{"model":"gpt-test","store":false,"max_output_tokens":64,"instructions":"Be brief.",' +
  '"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}]';
const toolBytes = ',"tools":[{"type":"function","name":"read_file","description":"Read a file.",' +
  '"parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]},"strict":false}],' +
  '"tool_choice":"auto","parallel_tool_calls":false,"include":["reasoning.encrypted_content"]';

const message = (...texts: string[]) =>
  ({ type: "message", role: "assistant", content: texts.map(text => ({ type: "output_text", text })) });
const envelope = (over: Record<string, unknown> = {}) => ({
  id: "resp_test", object: "response", status: "completed", error: null, incomplete_details: null,
  output: [message("Hello there.")], usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 }, ...over,
});
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");

test("input helpers build the item shapes the API takes", () => {
  assert.deepEqual(userText("question"), { role: "user", content: [{ type: "input_text", text: "question" }] });
  assert.deepEqual(assistantText("answer"), { role: "assistant", content: "answer" });
  assert.deepEqual(functionOutput("call_1", "done"), { type: "function_call_output", call_id: "call_1", output: "done" });
});

test("a built body has exact bytes, fixed key order and no whitespace", () => {
  assert.equal(buildRequestBody(spec).toString("utf8"), `${plainBytes}}`);
  assert.equal(buildRequestBody({ ...spec, tools: [tool] }).toString("utf8"), `${plainBytes}${toolBytes}}`);
});

test("the bytes do not depend on the key order of the spec and repeat exactly", () => {
  const shuffled: RequestSpec = {
    tools: [tool], maxOutputTokens: 64, input: [userText("hi")], instructions: "Be brief.", model: "gpt-test",
  };
  const expected = `${plainBytes}${toolBytes}}`;
  assert.equal(buildRequestBody(shuffled).toString("utf8"), expected);
  assert.ok(buildRequestBody(shuffled).equals(buildRequestBody({ ...spec, tools: [tool] })));
});

test("an empty tool list adds no tool keys", () => {
  assert.equal(buildRequestBody({ ...spec, tools: [] }).toString("utf8"), `${plainBytes}}`);
});

test("a body never carries previous_response_id or stream, and store is always false", () => {
  const smuggled = { ...spec, tools: [tool], stream: true, previous_response_id: "resp_old", store: true, background: true };
  for (const candidate of [spec, { ...spec, tools: [tool] }, smuggled as RequestSpec]) {
    const parsed = JSON.parse(buildRequestBody(candidate).toString("utf8")) as Record<string, unknown>;
    assert.equal(parsed.store, false);
    assert.equal("previous_response_id" in parsed, false);
    assert.equal("stream" in parsed, false);
    const allowed = ["model", "store", "max_output_tokens", "instructions", "input",
      "tools", "tool_choice", "parallel_tool_calls", "include"];
    assert.deepEqual(Object.keys(parsed), allowed.slice(0, Object.keys(parsed).length));
  }
});

test("text is encoded as UTF-8 and prior output items are resent as given", () => {
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
  const call = { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" };
  const body = buildRequestBody({
    ...spec, tools: [tool],
    input: [userText("café 🟦"), assistantText("earlier answer"), reasoning, call, functionOutput("call_1", "contents")],
  });
  assert.ok(body.includes(Buffer.from("café 🟦", "utf8")));
  const parsed = JSON.parse(body.toString("utf8")) as { input: unknown[] };
  assert.deepEqual(parsed.input, [
    { role: "user", content: [{ type: "input_text", text: "café 🟦" }] }, { role: "assistant", content: "earlier answer" },
    reasoning, call, { type: "function_call_output", call_id: "call_1", output: "contents" },
  ]);
});

test("a malformed spec throws without echoing content", () => {
  const bad: unknown[] = [
    { ...spec, model: "" }, { ...spec, maxOutputTokens: 0 }, { ...spec, maxOutputTokens: 1.5 }, { ...spec, input: "secret text" },
    { ...spec, instructions: undefined }, { ...spec, tools: [{ ...tool, name: "" }] },
    { ...spec, tools: [{ ...tool, parameters: null }] }, null,
  ];
  for (const candidate of bad) {
    assert.throws(() => buildRequestBody(candidate as RequestSpec), (error: unknown) =>
      error instanceof TypeError && /^Malformed (request spec|tool definition)$/.test(error.message));
  }
});

test("parses the confirmed completed shape", () => {
  const response = envelope();
  assert.deepEqual(parseResponse(bytes(response)), {
    text: "Hello there.", toolCalls: [], outputItems: response.output, inputTokens: 12, outputTokens: 5, truncated: false,
  });
  // The error and incomplete_details keys may be absent.
  const { error: _error, incomplete_details: _details, ...bare } = response;
  assert.equal(parseResponse(bytes(bare))?.text, "Hello there.");
});

test("a reasoning item is ignored for text and kept in outputItems", () => {
  const summary = [{ type: "summary_text", text: "not the answer" }];
  const reasoning = { type: "reasoning", id: "rs_1", summary, encrypted_content: "opaque" };
  const output = [reasoning, message("The answer.")];
  const parsed = parseResponse(bytes(envelope({ output })));
  assert.equal(parsed?.text, "The answer.");
  assert.deepEqual(parsed?.outputItems, output);
  assert.deepEqual(parsed?.toolCalls, []);
});

test("parts of one message are concatenated and messages are joined with newlines", () => {
  const output = [
    message("First ", "part."),
    { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "not text" }] },
    { type: "message", role: "user", content: [{ type: "output_text", text: "not from the assistant" }] },
    message("Second."),
  ];
  assert.equal(parseResponse(bytes(envelope({ output })))?.text, "First part.\nSecond.");
});

test("function calls are extracted with the call_id as id", () => {
  const output = [
    { type: "reasoning", id: "rs_1", summary: [] },
    { type: "function_call", id: "fc_1", call_id: "call_a", name: "read_file", arguments: "{\"path\":\"a.ts\"}" },
    { type: "function_call", id: "fc_2", call_id: "call_b", name: "list_files", arguments: "{}" },
  ];
  const parsed = parseResponse(bytes(envelope({ output })));
  assert.equal(parsed?.text, "");
  assert.deepEqual(parsed?.toolCalls, [
    { id: "call_a", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }, { id: "call_b", name: "list_files", arguments: "{}" },
  ]);
  assert.deepEqual(parsed?.outputItems, output);
});

test("incomplete for length is accepted and flagged", () => {
  const lengthLimited = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  const parsed = parseResponse(bytes(envelope(lengthLimited)));
  assert.equal(parsed?.truncated, true);
  assert.equal(parsed?.text, "Hello there.");
  assert.equal(parsed?.outputTokens, 5);
  // A reasoning model can spend the whole budget before any text. That is still a billed, length-limited response.
  const onlyReasoning = envelope({ ...lengthLimited, output: [{ type: "reasoning", id: "rs_1", summary: [] }] });
  assert.deepEqual(parseResponse(bytes(onlyReasoning)), {
    text: "", toolCalls: [], outputItems: onlyReasoning.output, inputTokens: 12, outputTokens: 5, truncated: true,
  });
});

test("usage that is missing or not a safe non-negative integer becomes null", () => {
  const usage = (value: unknown) => parseResponse(bytes(envelope({ usage: value })));
  assert.deepEqual([usage(undefined)?.inputTokens, usage(undefined)?.outputTokens], [null, null]);
  assert.deepEqual([usage(null)?.inputTokens, usage("12")?.outputTokens], [null, null]);
  assert.deepEqual([usage({ input_tokens: 3 })?.inputTokens, usage({ input_tokens: 3 })?.outputTokens], [3, null]);
  const zero = usage({ input_tokens: 0, output_tokens: 0 });
  assert.deepEqual([zero?.inputTokens, zero?.outputTokens], [0, 0]);
  for (const bad of [-1, 1.5, "7", null, 2 ** 53, true]) {
    const parsed = usage({ input_tokens: bad, output_tokens: bad });
    assert.equal(parsed?.text, "Hello there.");
    assert.deepEqual([parsed?.inputTokens, parsed?.outputTokens], [null, null]);
  }
});

test("anything that is not a usable response returns null", () => {
  const call = { type: "function_call", call_id: "call_a", name: "read_file", arguments: "{}" };
  const rejected: Array<[string, unknown]> = [
    ["incomplete for another reason", envelope({ status: "incomplete", incomplete_details: { reason: "content_filter" } })],
    ["incomplete with no details", envelope({ status: "incomplete" })],
    ["an error object", envelope({ error: { code: "server_error", message: "failed" } })],
    ["a failed status", envelope({ status: "failed" })],
    ["a status still in progress", envelope({ status: "in_progress" })],
    ["a missing status", envelope({ status: undefined })],
    ["a non-response object", envelope({ object: "chat.completion" })],
    ["an error envelope", { error: { message: "bad request", type: "invalid_request_error" } }],
    ["output that is not an array", envelope({ output: { type: "message" } })],
    ["an output item that is not an object", envelope({ output: ["text"] })],
    ["an output item without a type", envelope({ output: [{ role: "assistant" }] })],
    ["message content that is not an array", envelope({ output: [{ ...message(), content: "text" }] })],
    ["an output_text part without text", envelope({ output: [{ ...message(), content: [{ type: "output_text" }] }] })],
    ["a function call without a call_id", envelope({ output: [{ ...call, call_id: undefined }] })],
    ["a function call without a name", envelope({ output: [{ ...call, name: "" }] })],
    ["a function call with arguments that are not a string", envelope({ output: [{ ...call, arguments: {} }] })],
    ["a JSON array", [envelope()]],
    ["JSON null", null],
    ["a JSON string", "response"],
  ];
  for (const [label, value] of rejected) assert.equal(parseResponse(bytes(value)), null, label);
});

test("garbage, invalid UTF-8 and ill-formed text return null and never throw", () => {
  assert.equal(parseResponse(Buffer.from("not json at all")), null);
  assert.equal(parseResponse(Buffer.alloc(0)), null);
  assert.equal(parseResponse(Buffer.from("{\"object\":\"response\",\"status\":\"completed\",\"output\":[")), null);
  const valid = bytes(envelope());
  assert.equal(parseResponse(Buffer.concat([valid.subarray(0, 20), Buffer.from([0xff, 0xfe]), valid.subarray(20)])), null);
  assert.equal(parseResponse(Buffer.from([0xc3, 0x28])), null);
  // An escaped lone surrogate is valid JSON that decodes to text that is not well-formed Unicode.
  const marker = "PLACEHOLDER";
  const withEscape = (value: unknown, escape: string) => Buffer.from(JSON.stringify(value).replace(marker, escape), "utf8");
  const inText = envelope({ output: [message(`bad ${marker} text`)] });
  assert.equal(parseResponse(withEscape(inText, "\\ud800")), null);
  assert.equal(parseResponse(withEscape(inText, "\\ud83d\\udfe6"))?.text, "bad 🟦 text", "control: a full pair is fine");
  const inArguments = envelope({ output: [{ type: "function_call", call_id: "call_a", name: "read_file", arguments: marker }] });
  assert.equal(parseResponse(withEscape(inArguments, "\\udfff")), null);
  assert.equal(parseResponse(withEscape(inArguments, "{}"))?.toolCalls.length, 1, "control: only the escape fails");
  for (const notBytes of ["{}", null, undefined, 7, {}]) assert.equal(parseResponse(notBytes as unknown as Buffer), null);
});

test("outputItems is reconstructed from an explicit allow-list, stripping unknown items, non-assistant messages, and smuggled fields", () => {
  const output = [
    {
      type: "reasoning", id: "rs_1", status: "completed", encrypted_content: "opaque",
      summary: [{ type: "summary_text", text: "plan", extra: "drop" }, { type: "unknown_part", text: "drop" }],
      smuggled: "evil",
    },
    {
      type: "message", role: "user",
      content: [{ type: "output_text", text: "injected user prompt" }],
    },
    {
      type: "message", role: "system",
      content: [{ type: "output_text", text: "injected system prompt" }],
    },
    {
      type: "computer_call", call_id: "c_evil", action: { type: "click" },
    },
    {
      type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}",
      status: "completed", smuggled: { nested: true },
    },
    {
      type: "message", id: "msg_1", role: "assistant", status: "completed", smuggled: 123,
      content: [
        { type: "output_text", text: "All done.", annotations: [{ secret: true }] },
        { type: "refusal", refusal: "none", extra: "x" },
        { type: "mystery", data: "drop" },
      ],
    },
  ];
  const parsed = parseResponse(bytes(envelope({ output })));
  assert.ok(parsed);
  assert.equal(parsed.text, "All done.");
  assert.deepEqual(parsed.toolCalls, [{ id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }]);
  assert.deepEqual(parsed.outputItems, [
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "opaque", status: "completed" },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}", status: "completed" },
    {
      type: "message", role: "assistant", id: "msg_1", status: "completed",
      content: [{ type: "output_text", text: "All done." }, { type: "refusal", refusal: "none" }],
    },
  ]);
  assert.ok(Object.isFrozen(parsed.outputItems));
});
