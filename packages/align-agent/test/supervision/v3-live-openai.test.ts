// Opt-in live checks against the real provider. They make a few small paid requests to the cheap test model, so they
// are skipped unless asked for:
//   ALIGN_V3_LIVE_TEST=1 ALIGN_V3_TEST_KEY_FILE=<path to a key file> node --test test/supervision/v3-live-openai.test.ts
// The key is read inside the readKey callback only. Nothing printed here is derived from the key, and the response
// body is never printed, because a provider error can echo part of a key.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import { review } from "../../src/supervision/v3/ask.ts";
import { change } from "../../src/supervision/v3/change.ts";
import { OPENAI_HOST, OPENAI_PATH, TEST_MODEL } from "../../src/supervision/v3/config.ts";
import { listTransfers, summarizeTransfers } from "../../src/supervision/v3/receipts.ts";
import { buildRequestBody, parseResponse, userText } from "../../src/supervision/v3/responses.ts";
import { httpsTransport } from "../../src/supervision/v3/transport.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import { makeStack, scratchDir, stopStacks, syntheticRepo } from "./v3-support/stack.ts";

const keyFile = process.env.ALIGN_V3_TEST_KEY_FILE ?? "";
function readable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}
const skip = process.env.ALIGN_V3_LIVE_TEST === "1" && keyFile !== "" && readable(keyFile) ? false
  : "set ALIGN_V3_LIVE_TEST=1 and ALIGN_V3_TEST_KEY_FILE to a readable key file to make the one live request";

/** A short, key-free description of a failed exchange: the provider's error type and code, never its message. */
function errorKind(body: Buffer | null): string {
  try {
    const error = (JSON.parse(body!.toString("utf8")) as { error?: { type?: unknown; code?: unknown } }).error;
    const safe = (value: unknown) => typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : "other";
    return `type=${safe(error?.type)} code=${safe(error?.code)}`;
  } catch { return "no parseable error body"; }
}

test("live: one small request round-trips through the real transport", { skip, timeout: 120_000 }, async () => {
  const transport = httpsTransport({
    readKey: () => {
      try { return fs.readFileSync(keyFile, "utf8").trim() || null; } catch { return null; }
    },
  });
  assert.equal(transport.host, OPENAI_HOST);
  assert.equal(transport.path, OPENAI_PATH);
  const body = buildRequestBody({
    model: TEST_MODEL, instructions: "Answer in one short sentence.", input: [userText("Say hello.")], maxOutputTokens: 64,
  });
  let gateCalls = 0;
  const result = await transport.post(body, { timeoutMs: 90_000, beforeWrite: () => { gateCalls++; return true; } });

  assert.equal(result.send, "sent", "the request did not get an HTTP response");
  assert.equal(gateCalls, 1);
  assert.equal(result.status, 200, `the provider answered ${result.status} (${errorKind(result.body)})`);
  assert.ok(result.body, "the response had no body");
  const parsed = parseResponse(result.body);
  assert.ok(parsed, "the response body was not a usable completed response");
  assert.ok(parsed.text.trim().length > 0, `the response had no text (truncated=${parsed.truncated})`);
  assert.ok(Number.isSafeInteger(parsed.inputTokens) && parsed.inputTokens! > 0, "input token usage is missing");
  assert.ok(Number.isSafeInteger(parsed.outputTokens) && parsed.outputTokens! > 0, "output token usage is missing");
});

// ---- The whole pipeline against the real provider ------------------------------------------------------------------
// A synthetic repository, a software approval key, the real HTTPS transport and the cheap test model. The change runs
// its tools through the executor as a local process. Only counts, sizes and costs are printed, never content.

const scratch = scratchDir("align-v3-live-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });
const liveTransport = () => httpsTransport({
  readKey: () => {
    try { return fs.readFileSync(keyFile, "utf8").trim() || null; } catch { return null; }
  },
});
const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
/** A refusal's code only. Its message is fixed text, but nothing from a provider is ever printed here. */
const refusalCode = (err: unknown): string => err instanceof V3Refusal ? `refused: ${err.code}` : "failed with an unexpected error";

test("live: a review and then a change, in one conversation, with the cheap model", { skip, timeout: 300_000 }, async t => {
  const s = await makeStack(scratch, { localRunner: true, transport: liveTransport(), limits: { outputTokens: 4096, stepsPerChange: 10 } });
  assert.equal(s.rt.cfg.destination.model, TEST_MODEL);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "README.md": "# Synthetic calculator\n" });
  const id = { harness: "antigravity", session: "live-1", cwd: repo.root };

  const reviewed = await review(s.rt, { ...id, prompt: "What is wrong with the add function in src/app.ts? Answer in two sentences." })
    .catch(err => assert.fail(`the live review ${refusalCode(err)}`));
  assert.equal(reviewed.status, "done");
  assert.ok(reviewed.review.trim().length > 20, "the review had no usable text");
  assert.ok(reviewed.cost_usd > 0, "the review recorded no cost");
  assert.equal(s.helper.calls.length, 1);

  const changed = await change(s.rt, { ...id, instruction: "In src/app.ts the add function subtracts. Make it add. Change nothing else." })
    .catch(err => assert.fail(`the live change ${refusalCode(err)}`));
  assert.equal(changed.status, "done");
  assert.equal(changed.receipt, reviewed.receipt, "the change continued the review's conversation");
  assert.equal(s.helper.calls.length, 1, "no second approval window");
  assert.ok(changed.steps >= 2, "the model answered without using a tool, so the tool loop was not exercised");
  assert.equal(changed.incomplete, false);
  assert.equal(changed.landed, "applied");
  assert.match(repo.read("src/app.ts"), /return a \+ b;/);
  assert.doesNotMatch(repo.read("src/app.ts"), /a - b/);
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts");

  const summary = summarizeTransfers(s.rt.db, { conversationId: reviewed.receipt });
  const rows = listTransfers(s.rt.db, { conversationId: reviewed.receipt, limit: 200 });
  assert.ok(rows.every(row => row.outcome === "sent"), "every transfer in the conversation was recorded as sent");
  t.diagnostic(`model=${changed.model} review_files=${reviewed.files_sent} change_steps=${changed.steps} transfers=${summary.transfers} ` +
    `bytes=${summary.bytes} cost_usd=${(summary.costMicros / 1_000_000).toFixed(6)}`);
});
