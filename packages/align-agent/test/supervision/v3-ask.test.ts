// The review pipeline end to end, with a software approval key and an in-process provider. Every repository is
// synthetic. Nothing here reaches a network.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import { dollars, forgetRepo, recentHistory, repoPaths, review, usd } from "../../src/supervision/v3/ask.ts";
import type { ReviewRequest } from "../../src/supervision/v3/ask.ts";
import { keyFingerprint, OPENAI_HOST, OPENAI_PATH } from "../../src/supervision/v3/config.ts";
import { listTransfers, transferBytes } from "../../src/supervision/v3/receipts.ts";
import { listRules } from "../../src/supervision/v3/rules.ts";
import { pause } from "../../src/supervision/v3/runtime.ts";
import { setDailyLimit } from "../../src/supervision/v3/spend.ts";
import { mockTransport } from "../../src/supervision/v3/transport.ts";
import type { MockReply } from "../../src/supervision/v3/transport.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { RefusalCode, Transport } from "../../src/supervision/v3/types.ts";
import { endPause, lateReply, makeStack, scratchDir, storedBlobs, syntheticRepo, textReply } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-ask-");
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// Synthetic values in the shape of real secrets, assembled at run time so no scanner mistakes this file for a leak.
const PLANTED_TOKEN = "ghp_" + "Zq3LmT8vXc1Rb7Nw5Kd9Py2Hs6Jf4Ga0UeWi";
const PLANTED_PASSWORD = "Tr0ub4dor" + "-synthetic-" + "9f8e7d6c5b4a";

const APP = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
function ask(root: string, more: Partial<ReviewRequest> = {}): ReviewRequest {
  return { harness: "antigravity", session: "session-1", cwd: root, prompt: "Review the add function.", ...more };
}
async function refusal(work: Promise<unknown>): Promise<RefusalCode> {
  try {
    await work;
  } catch (err) {
    assert.ok(err instanceof V3Refusal, `expected a refusal, got ${String(err)}`);
    assert.ok(err.message.length > 0 && err.next.length > 0, "a refusal says what happened and what to do next");
    return err.code;
  }
  assert.fail("expected a refusal");
}

test("first review in a new repository: one window, one send, the review in the result", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "README.md": "# Synthetic\n" });
  s.replies.push(textReply("The add function is correct."));

  const result = await review(s.rt, ask(repo.root));

  assert.equal(s.helper.calls.length, 1, "exactly one approval window");
  assert.equal(s.helper.calls[0].kind, "repo_rule");
  assert.match(s.helper.calls[0].statement, /Codex may review and edit this repository\./);
  assert.match(s.helper.calls[0].statement, /The first request is a review: 2 files/);
  assert.equal(s.transport.sent.length, 1, "exactly one request left");
  assert.equal(result.review, "The add function is correct.");
  assert.equal(result.files_sent, 2);
  assert.equal(result.first_use, true);
  assert.equal(result.model, s.rt.cfg.destination.model);

  const body = s.sentJson()[0];
  assert.equal(body.store, false);
  assert.equal(body.previous_response_id, undefined);
  assert.match(JSON.stringify(body.input), /export function add/);

  const transfers = listTransfers(s.rt.db, { conversationId: result.receipt });
  assert.deepEqual(transfers.map(t => [t.direction, t.outcome]).sort(), [["to_harness", "sent"], ["to_provider", "sent"]]);
  const sent = transfers.find(t => t.direction === "to_provider")!;
  assert.deepEqual(transferBytes(s.home, sent.sha256), s.transport.sent[0], "the receipt holds the exact bytes that left");
  // This request cost a few millionths of a dollar. The result gives the recorded cost exactly and never calls it free.
  assert.ok(sent.costMicros! > 0 && sent.costMicros! < 50, `the test needs a cost under 50 micro-dollars, got ${sent.costMicros}`);
  assert.equal(result.cost_usd, sent.costMicros! / 1_000_000);
  assert.equal(s.notifications.length, 1, "one quiet notification");
  assert.match(s.notifications[0].text, /2 files .* to OpenAI\. 0 secrets removed first\./);
});

test("an amount has two decimals, and is printed in full when two decimals would call something spent free", () => {
  const cases: Array<[number, string, number]> = [
    [0, "$0.00", 0], [5_000_000, "$5.00", 5], [7_500_000, "$7.50", 7.5], [12_345, "$0.01", 0.012345],
    [1, "$0.000001", 0.000001], [20, "$0.00002", 0.00002], [43, "$0.000043", 0.000043], [4_900, "$0.0049", 0.0049],
  ];
  for (const [micros, text, number] of cases) {
    assert.equal(dollars(micros), text, String(micros));
    assert.equal(usd(micros), number, String(micros));
  }
  for (let micros = 1; micros <= 20_000; micros++) {
    assert.notEqual(dollars(micros), "$0.00", String(micros));
    assert.ok(usd(micros) > 0);
  }
});

test("a second review in the same session: no window, same conversation, earlier turns resent", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push(textReply("First answer."), textReply("Second answer."));

  const first = await review(s.rt, ask(repo.root));
  const second = await review(s.rt, ask(repo.root, { prompt: "And is it tested?" }));

  assert.equal(s.helper.calls.length, 1, "no second window");
  assert.equal(second.first_use, false);
  assert.equal(second.receipt, first.receipt, "the follow-up continues the conversation");
  const input = JSON.stringify(s.sentJson()[1].input);
  assert.match(input, /First answer\./);
  assert.match(input, /And is it tested\?/);
  assert.equal(s.notifications.length, 1, "later transfers in the session post nothing");

  // Another session of the same harness starts its own conversation under the same rule, still with no window.
  const other = await review(s.rt, ask(repo.root, { session: "session-2" }));
  assert.notEqual(other.receipt, first.receipt);
  assert.equal(s.helper.calls.length, 1);
});

test("planted secrets are removed from the request, the prompt, the answer and everything recorded", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, {
    "src/config.ts": `export const token = "${PLANTED_TOKEN}";\nexport const port = 8080;\n`,
    "src/app.ts": APP,
  });
  repo.write("src/db.ts", `export const host = "localhost";\nexport const pool = 10;\nconst DB_PASSWORD = "${PLANTED_PASSWORD}";\n`); // uncommitted, so it is in the diff too
  s.replies.push(textReply(`You committed ${PLANTED_TOKEN} in src/config.ts.`));

  const result = await review(s.rt, ask(repo.root, { prompt: `Check config. My token is ${PLANTED_TOKEN}.` }));

  assert.ok(result.secrets_removed >= 3, `secrets removed: ${result.secrets_removed}`);
  const everything = [...s.transport.sent.map(b => b.toString("utf8")), ...storedBlobs(s.home), result.review, s.helper.calls[0].statement];
  for (const text of everything) {
    assert.ok(!text.includes(PLANTED_TOKEN), "the planted token left the machine or was stored");
    assert.ok(!text.includes(PLANTED_PASSWORD), "the planted password left the machine or was stored");
  }
  assert.match(s.transport.sent[0].toString("utf8"), /\[redacted\]/);
  assert.match(result.review, /You committed \[redacted\] in src\/config\.ts\./);
  assert.match(s.sentJson()[0].input ? JSON.stringify(s.sentJson()[0].input) : "", /port = 8080/, "ordinary code is kept");
});

test("cancel sends nothing; Allow once covers one request and asks again next time", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });

  s.helper.script("cancel");
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "decision_cancelled");
  assert.equal(s.transport.sent.length, 0);
  assert.deepEqual(listRules(s.rt.db), []);
  assert.deepEqual(listTransfers(s.rt.db), []);

  s.helper.script("timeout");
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "decision_expired");
  assert.equal(s.transport.sent.length, 0);

  s.helper.script("once");
  const once = await review(s.rt, ask(repo.root));
  assert.equal(once.first_use, true);
  assert.equal(s.transport.sent.length, 1);
  assert.deepEqual(listRules(s.rt.db), [], "a used one-time approval authorizes nothing more");

  // The next request shows the window again, and Always then makes it standing.
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 4);
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 4);
  assert.equal(listRules(s.rt.db).length, 1);
});

test("a changed destination or a new harness shows the window again with the new facts", async () => {
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const s = await makeStack(scratch);
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 1);

  // A second harness has not been approved to receive this repository's results.
  await review(s.rt, ask(repo.root, { harness: "claude-code", session: "cc-1" }));
  assert.equal(s.helper.calls.length, 2);
  assert.match(s.helper.calls[1].statement, /Results come back to Antigravity .* and Claude Code/);
  // After that, both work with no window.
  await review(s.rt, ask(repo.root));
  await review(s.rt, ask(repo.root, { harness: "claude-code", session: "cc-1" }));
  assert.equal(s.helper.calls.length, 2);

  // The same home with another model: the rule no longer matches what would be sent.
  const changed = { ...s.rt, cfg: Object.freeze({ ...s.rt.cfg, destination: Object.freeze({ ...s.rt.cfg.destination, retention: "30 days" }) }) };
  await review(changed, ask(repo.root));
  assert.equal(s.helper.calls.length, 3);
  assert.match(s.helper.calls[2].statement, /Retention: 30 days\./);
});

test("a replaced provider key shows the window again, and is never used under the old approval", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const first = "synthetic-provider-key-one", second = "synthetic-provider-key-two";
  const bound = (): unknown[] => listRules(s.rt.db).map(r => (JSON.parse(r.binding) as { key?: unknown }).key);

  s.setKey(first);
  await review(s.rt, ask(repo.root));
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 1, "one window for the first key");
  assert.deepEqual(bound(), [keyFingerprint(first)], "the rule is bound to a fingerprint of the key it was approved with");
  assert.equal(JSON.stringify(listRules(s.rt.db)).includes(first), false, "no part of the key is stored in the rule");

  // The key file is replaced. The rule was approved for requests sent with the first key, so it no longer covers this.
  s.setKey(second);
  const again = await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 2, "the window is shown again");
  assert.equal(s.helper.calls[1].kind, "repo_rule");
  assert.equal(again.first_use, true);
  assert.deepEqual(bound(), [keyFingerprint(second)], "the new rule replaces the old one");
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 2, "and then no further window");
  assert.equal(s.transport.sent.length, 4);

  // The key changes after the rule was checked and before the request is written: nothing is sent.
  s.wire.keyId = keyFingerprint("synthetic-provider-key-three");
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "rule_suspended");
  assert.equal(s.transport.sent.length, 4, "no request left with a key the rule was not approved for");
  assert.equal(s.helper.calls.length, 2, "and no window was shown for it");
  const refused = listTransfers(s.rt.db).filter(t => t.direction === "to_provider" && t.outcome === "refused");
  assert.equal(refused.length, 1, "the refusal is on the record");
  s.wire.keyId = null;
  assert.equal((await review(s.rt, ask(repo.root))).review, "Looks fine.");

  // Declining the window for a new key sends nothing with it.
  s.setKey("synthetic-provider-key-four");
  s.helper.script("cancel");
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "decision_cancelled");
  assert.equal(s.transport.sent.length, 5);
});

test("a transport that holds a key of its own binds the rule to that key, as the live transport does", async () => {
  // The real transport reads its key itself. A rule has to be bound to the key its requests go out with, and not to a
  // key kept somewhere else, or the first request is refused as sent with another key than the one approved.
  const keys = ["synthetic-transport-key-one", "synthetic-transport-key-two"];
  let current: string | null = keys[0];
  const inner = mockTransport(() => textReply("Looks fine."),
    { host: OPENAI_HOST, path: OPENAI_PATH, keyId: () => current === null ? "no-key" : keyFingerprint(current) });
  const transport: Transport = {
    host: inner.host, path: inner.path, post: (body, options) => inner.post(body, options),
    keyId: () => current === null ? null : keyFingerprint(current),
  };
  const s = await makeStack(scratch, { transport });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const bound = (): unknown[] => listRules(s.rt.db).map(r => (JSON.parse(r.binding) as { key?: unknown }).key);

  assert.equal(s.rt.keyId(), keyFingerprint(keys[0]));
  assert.equal((await review(s.rt, ask(repo.root))).review, "Looks fine.");
  assert.deepEqual(bound(), [keyFingerprint(keys[0])]);
  assert.equal(inner.sent.length, 1);

  // A key stored in Align's own folder is not the one these requests go out with, so it decides nothing here.
  s.setKey("synthetic-stored-key");
  assert.equal(s.rt.keyId(), keyFingerprint(keys[0]));
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 1, "no window: the key in use did not change");
  assert.equal(inner.sent.length, 2);

  // The transport's key is replaced: the window shows again, and the new rule is bound to the new key.
  current = keys[1];
  assert.equal((await review(s.rt, ask(repo.root))).first_use, true);
  assert.equal(s.helper.calls.length, 2);
  assert.deepEqual(bound(), [keyFingerprint(keys[1])]);
  assert.equal(inner.sent.length, 3);

  // The transport has no key it can use: there is nothing to approve for, so no window and no send.
  current = null;
  assert.equal(s.rt.keyId(), null);
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "config_missing");
  assert.equal(s.helper.calls.length, 2);
  assert.equal(inner.sent.length, 3);
});

test("the daily limit stops the send and shows the raise window", async () => {
  const s = await makeStack(scratch, { limits: { dailyMicros: 1 } });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });

  s.helper.script("always", "cancel");
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "spend_cap_reached");
  assert.equal(s.transport.sent.length, 0, "nothing was sent past the limit");
  assert.deepEqual(s.helper.calls.map(c => c.kind), ["repo_rule", "raise_limit"]);
  assert.match(s.helper.calls[1].statement, /Raise the spending limit for \d{4}-\d{2}-\d{2}\./);

  // Approving the raise sends the same request under a new grant, with no further window.
  const result = await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 3);
  assert.equal(s.helper.calls[2].kind, "raise_limit");
  assert.equal(s.transport.sent.length, 1);
  assert.equal(result.review, "Looks fine.");
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 3, "the raised limit holds for the day");
});

test("concurrent requests hitting the daily limit coalesce into one raise-limit window", async () => {
  const s = await makeStack(scratch, { limits: { dailyMicros: 5_000_000 } });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  // Establish the repo rule first while daily limit allows it, then lower the stored standing limit below one request.
  await review(s.rt, ask(repo.root));
  assert.equal(setDailyLimit(s.rt.db, s.rt.cfg, 1), true);
  let releaseWindow!: () => void;
  const gate = new Promise<void>(resolve => { releaseWindow = resolve; });
  const originalDecide = s.helper.decide.bind(s.helper);
  let inFlightWindows = 0;
  let maxConcurrentWindows = 0;
  s.helper.decide = async challenge => {
    inFlightWindows++;
    maxConcurrentWindows = Math.max(maxConcurrentWindows, inFlightWindows);
    try {
      await gate;
      return await originalDecide(challenge);
    } finally {
      inFlightWindows--;
    }
  };
  const beforeCalls = s.helper.calls.length;
  const p1 = review(s.rt, ask(repo.root, { session: "concurrent-1" }));
  const p2 = review(s.rt, ask(repo.root, { session: "concurrent-2" }));
  await new Promise(r => setTimeout(r, 25));
  releaseWindow();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, "done");
  assert.equal(r2.status, "done");
  assert.equal(maxConcurrentWindows, 1, "raise-limit windows are serialized per runtime");
  assert.equal(s.helper.calls.length - beforeCalls, 1, "second concurrent request reuses the newly raised limit without a second prompt");
});

test("pause refuses new requests and withholds a result that arrives after it", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(s.rt, ask(repo.root));

  pause(s.rt.cfg, { PATH: "" });
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "paused");
  assert.equal(s.transport.sent.length, 1);
  endPause(s.rt.cfg);

  // Paused while the provider is answering: the answer is paid for, recorded as discarded, and never returned.
  s.replies.push(lateReply(textReply("Arrived too late."), () => { pause(s.rt.cfg, { PATH: "" }); }));
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "paused");
  assert.equal(s.transport.sent.length, 2, "the request had already left");
  endPause(s.rt.cfg);
  const outcomes = listTransfers(s.rt.db).filter(t => t.direction === "to_provider").map(t => t.outcome);
  assert.deepEqual(outcomes.sort(), ["discarded", "sent"]);
  assert.ok(!listTransfers(s.rt.db).some(t => t.direction === "to_harness" && transferBytes(s.home, t.sha256)?.includes("too late")));
});

test("revoking the rule while a request is running discards its result", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const first = await review(s.rt, ask(repo.root));
  const repoId = (s.rt.db.prepare("SELECT repo_id FROM v3_conversations WHERE id = ?").get(first.receipt) as { repo_id: string }).repo_id;

  s.replies.push(lateReply(textReply("Arrived after the revoke."), () => { assert.equal(forgetRepo(s.rt, repoId), 1); }));
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "authority_ended");
  assert.deepEqual(listRules(s.rt.db), []);
  const outcomes = listTransfers(s.rt.db).filter(t => t.direction === "to_provider").map(t => t.outcome);
  assert.deepEqual(outcomes.sort(), ["discarded", "sent"], "the late result is recorded as disclosed and unused");
  assert.equal(listTransfers(s.rt.db).filter(t => t.direction === "to_harness").length, 1, "only the first answer was returned");

  // Revoked before the write: nothing leaves at all.
  await review(s.rt, ask(repo.root));
  s.replies.push(() => { forgetRepo(s.rt, repoId); return textReply("Never requested."); });
  const before = s.transport.sent.length;
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "authority_ended");
  assert.equal(s.transport.sent.length, before);

  // The next request needs a new decision.
  await review(s.rt, ask(repo.root));
  assert.equal(s.helper.calls.length, 3);
});

test("setup problems are refused before anything is read or shown", async () => {
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const fresh = await makeStack(scratch, { enrolled: false });
  assert.equal(await refusal(review(fresh.rt, ask(repo.root))), "not_enrolled");
  assert.equal(fresh.helper.calls.length, 0);

  const s = await makeStack(scratch);
  assert.equal(await refusal(review(s.rt, ask(scratch))), "not_a_repo");
  const secretsOnly = syntheticRepo(scratch, { ".env": "A=1\n", "notes.pem": "x\n" });
  assert.equal(await refusal(review(s.rt, ask(secretsOnly.root))), "nothing_to_send");
  assert.equal(s.helper.calls.length, 0, "no window for a request that cannot be sent");
  assert.equal(s.transport.sent.length, 0);
});

test("provider failures are reported once and never retried", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push({ kind: "response", status: 500, body: "{}" });
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "bad_response");
  s.replies.push({ kind: "disconnect_before_response" });
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "send_unknown");
  s.replies.push({ kind: "never_connect" });
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "send_failed");
  assert.equal(s.transport.attempts, 3, "one attempt per request");
  // The session still works afterwards.
  assert.equal((await review(s.rt, ask(repo.root))).review, "Looks fine.");
});

test("at the turn limit a fresh conversation takes over without a window", async () => {
  const s = await makeStack(scratch, { limits: { turnsPerConversation: 2 } });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const a = await review(s.rt, ask(repo.root));
  const b = await review(s.rt, ask(repo.root));
  const c = await review(s.rt, ask(repo.root));
  assert.equal(a.receipt, b.receipt);
  assert.notEqual(c.receipt, a.receipt);
  assert.equal(s.helper.calls.length, 1);
});

test("named paths limit what is sent, whether given absolute or relative to the working directory", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, {
    "src/app.ts": APP, "src/util/math.ts": "export const two = 2;\n", "docs/private-notes.md": "Synthetic notes that were not asked about.\n",
    "README.md": "# Synthetic\n",
  });
  repo.write("docs/private-notes.md", "Synthetic notes, edited and not committed.\n");
  repo.write("src/app.ts", APP + "// edited and not committed\n");
  const sentText = () => JSON.stringify(s.sentJson().at(-1)!.input);

  const first = await review(s.rt, ask(repo.root, { paths: ["src"] }));
  assert.equal(first.files_sent, 2);
  assert.match(sentText(), /src\/app\.ts/);
  assert.match(sentText(), /src\/util\/math\.ts/);
  assert.match(sentText(), /edited and not committed/, "the uncommitted change under the named path is in the request");
  assert.doesNotMatch(sentText(), /private-notes|Synthetic notes|README/, "nothing outside the named path left, not even in the diff");

  // From a subdirectory, a relative path means relative to where the harness is working.
  const second = await review(s.rt, ask(`${repo.root}/src`, { paths: ["util/math.ts"] }));
  assert.equal(second.files_sent, 1);
  const third = await review(s.rt, ask(repo.root, { paths: [`${repo.root}/src/app.ts`] }));
  assert.equal(third.files_sent, 1);
  // The repository itself as a path is the same as naming nothing.
  const all = await review(s.rt, ask(repo.root, { paths: ["."] }));
  assert.equal(all.files_sent, 4);

  const before = s.transport.sent.length;
  // Paths that were named and hold nothing to send are not passed over in silence.
  assert.equal(await refusal(review(s.rt, ask(repo.root, { paths: ["../elsewhere", "/etc/hosts"] }))), "nothing_to_send");
  assert.equal(await refusal(review(s.rt, ask(repo.root, { paths: ["src/missing.ts"] }))), "nothing_to_send");
  assert.equal(s.transport.sent.length, before, "a refused request sends nothing");
});

test("every path that was named and not sent is in the window's count and in the result, with the reason", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, ".gitignore": ".env\nbuild/\n*.log\n" });
  repo.write(".env", "PORT=3000\n");
  repo.write("build/out.js", "export {};\n");
  repo.write("logs/run.log", "synthetic\n");

  const paths = ["src/app.ts", ".env", "build", "logs", "src/missing.ts", "/etc/hosts"];
  const result = await review(s.rt, ask(repo.root, { paths }));
  assert.equal(result.files_sent, 1);
  assert.deepEqual(result.left_out, [
    { path: ".env", reason: "ignored_by_git" }, { path: "build", reason: "ignored_by_git" }, { path: "logs", reason: "ignored_by_git" },
    { path: "/etc/hosts", reason: "outside_repository" }, { path: "src/missing.ts", reason: "not_found" },
  ]);
  assert.equal(result.left_out_count, 5);
  assert.equal(result.not_selected, 0);
  assert.match(s.helper.calls[0].statement, /1 file, 1 KB, 0 secrets removed, 4 files left out\./, "a file that does not exist is not left out");
  assert.doesNotMatch(s.transport.sent[0].toString("utf8"), /PORT=3000/);

});

test("when nothing that was named can be sent, the refusal names each path with the reason, and nothing leaves", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, {
    "src/app.ts": APP, "config/database.yml": "development:\n  pool: 5\n", "config/passwords.txt": "synthetic list\n", ".gitignore": ".env\n",
    [`notes/${PLANTED_TOKEN}.txt`]: "x\0y",
  });
  repo.write(".env", "PORT=3000\n");
  const says = async (paths: string[], what: string): Promise<void> => {
    await assert.rejects(review(s.rt, ask(repo.root, { paths })), (err: V3Refusal) => {
      assert.equal(err.code, "nothing_to_send");
      assert.equal(err.message, `Nothing that was named can be sent: ${what}.`);
      return true;
    });
  };
  const listed = "its name is on Align's list of files that usually hold credentials";
  await says(["config/database.yml"], `config/database.yml (${listed})`);
  await says([".env", "src/missing.ts", "/etc/hosts"], ".env (git ignores it), src/missing.ts (there is no such file), /etc/hosts (it is outside this repository)");
  await says([".env", "config"], `.env (git ignores it), config/database.yml (${listed}), config/passwords.txt (${listed})`);
  await says(["notes"], "notes/[redacted].txt (it is not a text file)");
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.helper.calls.length, 0, "no window for a request that has nothing to send");
});

test("a file that usually holds credentials never leaves through the diff: not when it is elsewhere, deleted, renamed, or its folder became a file", async () => {
  const s = await makeStack(scratch);
  // Plain values on purpose: nothing here has the shape of a secret, so only the rule about the file's name protects it.
  const repo = syntheticRepo(scratch, {
    "src/app.ts": APP, "README.md": "# Synthetic\n",
    ".env": "REGION=synthetic-region-kept-in-dot-env\n",
    "deploy/.npmrc": "registry=https://synthetic-registry.example.invalid/\n",
    ".aws/config": "[default]\nregion = synthetic-region-in-aws-config\noutput = synthetic-output-in-aws-config\n",
    "conf/.env.production": "TIER=synthetic-tier-under-conf\n", "conf/settings.txt": "ordinary = 1\n",
  });
  repo.write("src/app.ts", APP + "// edited and not committed\n");
  const everything = (): string => [...s.transport.sent.map(b => b.toString("utf8")), ...storedBlobs(s.home)].join("\n");
  const absent = (what: string): void => {
    for (const marker of ["synthetic-region-kept-in-dot-env", "synthetic-registry", "synthetic-region-in-aws-config", "synthetic-output-in-aws-config", "synthetic-tier-under-conf"]) {
      assert.ok(!everything().includes(marker), `${what}: ${marker} was sent or stored`);
    }
    assert.doesNotMatch(everything(), /deleted file mode|rename from/, `${what}: no file is shown as deleted or renamed`);
  };

  // Named paths: the files with those names are elsewhere in the repository and untouched.
  const named = await review(s.rt, ask(repo.root, { paths: ["src"] }));
  assert.equal(named.files_sent, 1);
  assert.match(JSON.stringify(s.sentJson().at(-1)!.input), /edited and not committed/);
  absent("with paths named");

  // The whole repository: the same files are there and are left out.
  await review(s.rt, ask(repo.root));
  absent("the whole repository");

  // One is deleted, and one is renamed to an ordinary name with a line changed. Their old text is in the last commit.
  fs.rmSync(`${repo.root}/.env`);
  fs.rmSync(`${repo.root}/deploy/.npmrc`);
  fs.renameSync(`${repo.root}/.aws/config`, `${repo.root}/notes.txt`);
  repo.write("notes.txt", "[default]\nregion = synthetic-region-in-aws-config\noutput = an ordinary line\n");
  await review(s.rt, ask(repo.root));
  const sent = JSON.stringify(s.sentJson().at(-1)!.input);
  // The file under its new, ordinary name is sent like any other file. What it held before is not.
  assert.match(sent, /notes\.txt/);
  assert.match(sent, /an ordinary line/);
  for (const marker of ["synthetic-region-kept-in-dot-env", "synthetic-registry", "synthetic-output-in-aws-config"]) {
    assert.ok(!everything().includes(marker), `after the delete and the rename: ${marker} was sent or stored`);
  }
  assert.doesNotMatch(everything(), /deleted file mode|rename from|\.aws\/config|\.npmrc/, "the old names and their text are not in any request");

  // The folder that held one becomes a file of the same name. git shows what was under a folder when it is given the
  // folder's name, so the new file's name is not given to it. The ordinary file that went with the folder is shown.
  fs.rmSync(`${repo.root}/conf`, { recursive: true });
  repo.write("conf", "the folder is a file now\n");
  await review(s.rt, ask(repo.root));
  const last = JSON.stringify(s.sentJson().at(-1)!.input);
  assert.match(last, /the folder is a file now/);
  assert.match(last, /deleted file mode 100644[^"]*conf\/settings\.txt/);
  assert.ok(!everything().includes("synthetic-tier-under-conf"), "after the folder became a file: its credentials file was sent or stored");
  assert.doesNotMatch(everything(), /\.env\.production/);
});

test("in a larger repository a review sends the change and a bounded amount of other files, and follow-ups keep working", async () => {
  // 80 files of about 2 KB. The allowance for files nobody changed or named is 16 KB here, and one request may hold 64 KB.
  const s = await makeStack(scratch, { limits: { inputBytes: 64 * 1024, contextBytes: 16 * 1024 } });
  const files: Record<string, string> = {};
  for (let i = 0; i < 80; i++) {
    const lines = [`// Synthetic module ${i}.`];
    for (let n = 0; n < 30; n++) lines.push(`export function value${i}x${n}(input: number): number {\n  return input * ${n + 1} + ${i};\n}`);
    files[`src/area${i % 4}/module${i}.ts`] = `${lines.join("\n")}\n`;
  }
  const repo = syntheticRepo(scratch, files);
  repo.write("src/area3/module3.ts", `${repo.read("src/area3/module3.ts")}export const edited = true;\n`);
  const sizes = (): number[] => s.transport.sent.map(body => body.byteLength);
  const lastInput = () => JSON.stringify(s.sentJson().at(-1)!.input);

  s.replies.push(textReply("First answer: the edit is fine."));
  const first = await review(s.rt, ask(repo.root, { prompt: "Review my change." }));
  assert.match(lastInput(), /export const edited = true/, "the uncommitted change is in the request");
  assert.match(lastInput(), /### src\/area3\/module3\.ts|src\/area3\/module3\.ts/);
  assert.ok(first.files_sent >= 2 && first.files_sent <= 12, `the change plus a few other files, got ${first.files_sent}`);
  assert.ok(sizes()[0] < 28 * 1024, `the request stays near the allowance, got ${sizes()[0]} bytes`);
  assert.equal(first.files_sent + first.not_selected, 80, "every other file is counted as not selected");
  assert.deepEqual(first.left_out, [], "a file that was only not selected is a count, not a list");
  assert.equal(first.left_out_count, 0);

  // A second and a third ask in the same conversation: the earlier questions and answers come along, the earlier
  // files do not, so the request does not grow turn by turn.
  s.replies.push(textReply("Second answer."), textReply("Third answer."));
  const second = await review(s.rt, ask(repo.root, { prompt: "Is the naming consistent?" }));
  assert.equal(second.receipt, first.receipt, "the same conversation");
  assert.match(lastInput(), /Review my change\./);
  assert.match(lastInput(), /First answer: the edit is fine\./);
  assert.match(lastInput(), /files and the uncommitted diff came with this message/);
  assert.equal(lastInput().split("export const edited = true").length - 1, 2, "the edited file and its diff appear once each, from this turn");
  await review(s.rt, ask(repo.root, { prompt: "Anything else?" }));
  assert.ok(sizes()[2] < sizes()[0] + 4 * 1024, `the third request is about the size of the first, got ${sizes()[2]} against ${sizes()[0]}`);

  // Naming a folder is asking for it: everything under it is sent, up to what one request may hold.
  const named = await review(s.rt, ask(repo.root, { session: "session-2", prompt: "Review area1.", paths: ["src/area1"] }));
  assert.equal(named.files_sent, 20);
  assert.equal(named.not_selected, 0);

  // A named folder larger than one request: what did not fit is listed, at most 25 entries, with the full count.
  const whole = await review(s.rt, ask(repo.root, { session: "session-3", prompt: "Review everything.", paths: ["src"] }));
  assert.ok(whole.files_sent >= 25 && whole.files_sent < 80);
  assert.equal(whole.left_out_count, 80 - whole.files_sent);
  assert.equal(whole.left_out.length, 25);
  assert.ok(whole.left_out.every(entry => entry.reason === "over_budget"));
  assert.ok(sizes().every(bytes => bytes <= 64 * 1024 + 2048), "no request passes the limit for one request");
});

test("resent history is the newest turns that fit, whole turns only", () => {
  const turn = (n: number, bytes: number) => [
    { role: "user" as const, text: `q${n}` }, { role: "assistant" as const, text: `a${n}`.padEnd(bytes, ".") },
  ];
  const history = [...turn(1, 100), ...turn(2, 100), ...turn(3, 100)];
  assert.deepEqual(recentHistory(history, 10_000), history);
  assert.deepEqual(recentHistory(history, 210).map(e => e.text.slice(0, 2)), ["q2", "a2", "q3", "a3"]);
  assert.deepEqual(recentHistory(history, 150).map(e => e.text.slice(0, 2)), ["q3", "a3"]);
  assert.deepEqual(recentHistory(history, 50), [], "a turn that does not fit is left out whole");
  assert.deepEqual(recentHistory([], 100), []);
});

/** Hold every approval window open for `ms`, as a person reading it would. */
function slowWindows(s: { helper: { decide: (...args: never[]) => Promise<unknown> } }, ms: number): void {
  const decide = s.helper.decide.bind(s.helper);
  (s.helper as { decide: unknown }).decide = async (...args: never[]) => {
    await new Promise(resolve => { setTimeout(resolve, ms); });
    return decide(...args);
  };
}

test("asks that arrive together in a repository with no rule share one window", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  slowWindows(s, 100);

  const [a, b] = await Promise.all([
    review(s.rt, ask(repo.root, { session: "s-a" })),
    review(s.rt, ask(repo.root, { session: "s-b" })),
  ]);
  assert.equal(s.helper.calls.length, 1, "one approval window per repository");
  assert.equal(a.first_use, true);
  assert.equal(b.first_use, false, "the second ask used the rule the first window made");
  assert.equal(listRules(s.rt.db).length, 1);

  // Two coding apps asking at once: the second window keeps the app the first one approved, so neither app is asked
  // again afterwards.
  const other = syntheticRepo(scratch, { "src/app.ts": APP });
  const results = await Promise.all([
    review(s.rt, ask(other.root, { harness: "claude-code", session: "cc-1" })),
    review(s.rt, ask(other.root, { harness: "codex", session: "cx-1" })),
  ]);
  assert.equal(results.length, 2);
  const windows = s.helper.calls.length;
  assert.match(s.helper.calls.at(-1)!.statement, /Claude Code/);
  await review(s.rt, ask(other.root, { harness: "claude-code", session: "cc-1" }));
  await review(s.rt, ask(other.root, { harness: "codex", session: "cx-1" }));
  assert.equal(s.helper.calls.length, windows, "no further window for either app");
});

/** A reply the provider holds back: `sending` settles once the request was written, and the answer waits for `release`. */
function heldReply(text: string): { reply: MockReply; sending: Promise<void>; release: () => void } {
  let sent!: () => void;
  let release!: () => void;
  const sending = new Promise<void>(resolve => { sent = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const plain = textReply(text);
  if (plain.kind !== "response") throw new Error("test setup: textReply gives a response");
  const body = plain.body;
  return {
    sending, release,
    reply: { kind: "response", status: plain.status, body: async () => { sent(); await released; return body as string; } },
  };
}

test("an answer under way is kept when another coding app's approval replaces the repository rule", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(s.rt, ask(repo.root, { harness: "claude-code", session: "cc-1" }));
  assert.equal(s.helper.calls.length, 1);

  // Claude Code's next question is with the provider when Codex asks for the first time and the person approves.
  const held = heldReply("Claude Code's answer.");
  s.replies.push(held.reply, textReply("Codex's answer."));
  const first = review(s.rt, ask(repo.root, { harness: "claude-code", session: "cc-1" }));
  await held.sending;
  const second = await review(s.rt, ask(repo.root, { harness: "codex", session: "cx-1" }));
  assert.equal(s.helper.calls.length, 2, "Codex needed its own window");
  assert.equal(listRules(s.rt.db).length, 1, "the new rule replaced the old one");
  held.release();
  const done = await first;
  assert.equal(done.review, "Claude Code's answer.");
  assert.equal(second.review, "Codex's answer.");
  const outcomes = listTransfers(s.rt.db).filter(t => t.direction === "to_provider").map(t => t.outcome);
  assert.deepEqual(outcomes, ["sent", "sent", "sent"], "nothing paid for was discarded");

  // A rule marked replaced with no live rule that covers this app still ends the turn under way.
  const later = heldReply("Never returned.");
  s.replies.push(later.reply);
  const third = review(s.rt, ask(repo.root, { harness: "codex", session: "cx-1" }));
  await later.sending;
  s.rt.db.prepare("UPDATE v3_rules SET revoked_at = ?, revoke_reason = 'replaced' WHERE revoked_at IS NULL").run(s.rt.cfg.now());
  later.release();
  assert.equal(await refusal(third), "authority_ended");
});

test("a turn under way keeps its answer when the same session asks again after the conversation expired", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const first = await review(s.rt, ask(repo.root));

  s.clock.skewMs = s.rt.cfg.limits.conversationMs - 30_000;
  const held = heldReply("Arrived after another question closed the conversation.");
  s.replies.push(held.reply, textReply("The parallel question's answer."));
  const running = review(s.rt, ask(repo.root));
  await held.sending;
  s.clock.skewMs += 60_000;
  const parallel = await review(s.rt, ask(repo.root));
  assert.notEqual(parallel.receipt, first.receipt, "the expired conversation is not continued");
  held.release();
  const done = await running;
  assert.equal(done.review, "Arrived after another question closed the conversation.");
  assert.equal(done.receipt, first.receipt);
  const outcomes = listTransfers(s.rt.db, { conversationId: first.receipt }).filter(t => t.direction === "to_provider").map(t => t.outcome);
  assert.deepEqual(outcomes, ["sent", "sent"], "nothing paid for was discarded");
});

test("an absolute named path through a symbolic link to the repository is inside it", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "README.md": "# Synthetic\n" });
  const link = `${scratch}/link-${Math.random().toString(16).slice(2, 10)}`;
  fs.symlinkSync(repo.root, link);

  assert.deepEqual(repoPaths(repo.root, link, [`${link}/src/app.ts`]), ["src/app.ts"]);
  assert.deepEqual(repoPaths(repo.root, repo.root, [`${link}/src/app.ts`]), ["src/app.ts"], "whatever form the working directory is in");
  assert.deepEqual(repoPaths(repo.root, link, [`${link}/src/not-yet.ts`]), ["src/not-yet.ts"], "a file that does not exist yet");
  assert.equal(repoPaths(repo.root, link, [link]), null, "the repository itself means no limit");
  assert.deepEqual(repoPaths(repo.root, link, ["src/app.ts"]), ["src/app.ts"]);
  assert.deepEqual(repoPaths(repo.root, link, [`${scratch}/elsewhere.ts`, "/etc/hosts"]), [], "outside stays outside");

  const result = await review(s.rt, ask(link, { paths: [`${link}/src/app.ts`] }));
  assert.equal(result.files_sent, 1);
});

test("a turn that starts before its conversation expires keeps its answer when the answer arrives after", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const first = await review(s.rt, ask(repo.root));

  s.clock.skewMs = s.rt.cfg.limits.conversationMs - 30_000;
  s.replies.push(lateReply(textReply("Arrived after the conversation's time ran out."), () => { s.clock.skewMs += 60_000; }));
  const second = await review(s.rt, ask(repo.root));
  assert.equal(second.review, "Arrived after the conversation's time ran out.");
  assert.equal(second.receipt, first.receipt);
  const outcomes = listTransfers(s.rt.db, { conversationId: first.receipt }).filter(t => t.direction === "to_provider").map(t => t.outcome);
  assert.deepEqual(outcomes, ["sent", "sent"], "nothing paid for was discarded");

  // The next ask starts a fresh conversation: the expiry still ends the old one for new turns.
  const third = await review(s.rt, ask(repo.root));
  assert.notEqual(third.receipt, first.receipt);
  assert.equal(s.helper.calls.length, 1);
});

test("an answer cut off before any text says so, and a lost answer points at a command that exists", async () => {
  const s = await makeStack(scratch);
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push({
    kind: "response", status: 200,
    body: JSON.stringify({
      object: "response", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, error: null,
      output: [{ type: "reasoning", id: "rs_1", summary: [] }], usage: { input_tokens: 100, output_tokens: 8_192 },
    }),
  });
  const cut = await review(s.rt, ask(repo.root)).then(() => null, (err: unknown) => err);
  assert.ok(cut instanceof V3Refusal);
  assert.equal(cut.code, "bad_response");
  assert.doesNotMatch(cut.message, /provider returned an error/i);
  assert.match(cut.message, /output allowance/);
  assert.match(cut.next, /fewer files/);

  s.replies.push({ kind: "disconnect_before_response" });
  const lost = await review(s.rt, ask(repo.root)).then(() => null, (err: unknown) => err);
  assert.ok(lost instanceof V3Refusal);
  assert.equal(lost.code, "send_unknown");
  assert.match(lost.next, /`align sent`/);
});

test("two asks that hit the daily limit together both go through once the person approves", async () => {
  const s = await makeStack(scratch, { limits: { dailyMicros: 1 } });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.helper.script("always", "cancel");
  assert.equal(await refusal(review(s.rt, ask(repo.root))), "spend_cap_reached");
  slowWindows(s, 100);

  const results = await Promise.all([
    review(s.rt, ask(repo.root, { session: "s-a" })),
    review(s.rt, ask(repo.root, { session: "s-b" })),
  ]);
  assert.deepEqual(results.map(r => r.status), ["done", "done"]);
});
