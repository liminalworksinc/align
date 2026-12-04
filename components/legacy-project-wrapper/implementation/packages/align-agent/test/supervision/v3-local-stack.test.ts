import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createExactGrantIssuer } from "../../src/supervision/broker/grant-issuer.ts";
import { loopbackGrantAudiences, OpenAILoopbackBroker, startOwnedOpenAIMock } from "../../src/supervision/broker/openai-broker.ts";
import { createFixtureDecisionDisplay, type FixtureChallengeInput } from "../../src/supervision/confirm/fixture-statement.ts";
import { createFixtureOsReceiptVerifier, prepareOsConfirmation, type CurrentFixtureOsContext, type FixtureOsReceipt } from "../../src/supervision/confirm/os-helper.ts";
import type { LocalReviewStatusPorts } from "../../src/supervision/harness/local-review-session.ts";
import { LocalReviewLeases, mockDestination, reviewClass, reviewMode } from "../../src/supervision/lease/local-lease.ts";
import type { CurrentReviewAuthority, LeaseLimits, LocalDecision, ReviewScope } from "../../src/supervision/lease/local-lease.ts";
import { exactUtf8, redactAtOrigin } from "../../src/supervision/redaction/origin-redact.ts";
import type { ConfirmChallenge, ConfirmScope } from "../../src/supervision/types/harness-v3-contract.ts";

type Snapshot = { [K in keyof LocalReviewStatusPorts]: ReturnType<LocalReviewStatusPorts[K]> };
const helper = process.env.ALIGN_CONFIRM_HELPER_BINARY;
const runOpts = { timeout: 15_000, skip: helper ? false : "set ALIGN_CONFIRM_HELPER_BINARY to the locally built macOS helper" };
const childPath = fileURLToPath(new URL("./rehearsal/v3-local-stack-child.ts", import.meta.url));
const now = Date.parse("2026-01-01T00:00:01Z");
const raw = "fixture review example blue square green circle sample café 🟦 [fixture-private:sample]";
const limits: LeaseLimits = { expiresAtMs: now + 60_000, turns: 2, inputBytes: 4000, outputBytes: 1000, runtimeMs: 20_000, resourceUnits: 8 };
const white = { notChecked: { last_confirmed: null, observation: "not_checked" }, unavailable: { last_confirmed: null, observation: "unavailable" } };
const confirmed = (state: string) => ({ last_confirmed: state, observation: "confirmed" });

function sortedJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const record = value as Record<string, unknown>; // Fixed challenge/receipt shapes contain no arrays.
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${sortedJson(record[key])}`).join(",")}}`;
}

function connect(t: TestContext) {
  const child = spawn(process.execPath, [childPath], { env: {}, stdio: ["pipe", "pipe", "pipe", "ipc"] });
  const closed = once(child, "close");
  // Attach immediately; the successful path still checks the actual close result.
  void closed.catch(() => {});
  const { stdin, stdout, stderr: childStderr } = child;
  assert.ok(stdin && stdout && childStderr);
  const lines = createInterface({ input: stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let stderr = "";
  let id = 0;
  childStderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const write = (request: object) => stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n");
  const rpc = async (method: string, params?: object) => {
    write({ id: ++id, method, params });
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const reply = JSON.parse(line.value);
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  };
  return {
    rpc,
    ready: () => write({ method: "notifications/initialized" }),
    tool: (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args }),
    async publish(reviewId: string, status: Snapshot) {
      const ack = once(child, "message");
      child.send({ reviewId, status });
      const [message] = await ack;
      assert.deepEqual(message, { received: true });
    },
    async close() {
      stdin.end();
      assert.deepEqual(await closed, [0, null], stderr);
      assert.equal(stderr, "");
    },
  };
}

for (const outcome of ["complete", "disconnect", "cancel"] as const) {
  test(`local v3 stack: parent-only authority, ${outcome} over read-only stdio`, runOpts, async t => {
    const mcp = connect(t);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const mock = await startOwnedOpenAIMock(outcome === "disconnect" ? outcome : "complete");
    t.after(() => mock.close());
    const signer = generateKeyPairSync("ed25519");
    const dispatchSigner = generateKeyPairSync("ed25519");
    const localSigner = generateKeyPairSync("ed25519");
    const publicKeyHex = signer.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
    const redacted = redactAtOrigin({ format: reviewClass, snapshot: raw, question: "compare blue square green circle?" });
    assert.equal(redacted.status, "ready");
    const { preview } = redacted;
    assert.match(preview.bodyUtf8, /café 🟦 \[redacted\]/u);
    assert.ok(!preview.bodyUtf8.includes("fixture-private"));
    const scope: ReviewScope = { owner: "fixture-owner", device: "fixture-device", originHarness: "fixture-origin",
      originSession: "fixture-origin-session", originEpoch: "fixture-origin-epoch", executorHarness: "fixture-executor",
      executorThread: "fixture-review", executorEpoch: "fixture-executor-epoch", workstream: "fixture-workstream",
      purpose: "fixture-review-purpose", attempt: "fixture-attempt", lineage: "fixture-lineage", checkout: "fixture-checkout",
      revision: "fixture-revision", snapshotDigest: preview.snapshotDigest, inputClass: reviewClass, mode: reviewMode };
    const authority: CurrentReviewAuthority = { scope, originOwner: scope.owner, executorOwner: scope.owner,
      verifiedDevice: scope.device, policyRevision: 1, consentSequence: 1, localReviewAllowed: true,
      authorEgressAllowed: true, localResultAllowed: true, ceiling: limits, destination: mockDestination };
    const actor = { personId: scope.owner, deviceId: scope.device, workspaceId: "fixture-workspace" };
    const audience = "fixture-test-parent-verifier";
    const policy = { workspaceId: actor.workspaceId, revision: authority.policyRevision, policyDigest: "b".repeat(64) };
    const displayLimits = { expiresAtMs: limits.expiresAtMs, maxTurns: limits.turns, maxInputBytes: limits.inputBytes,
      maxOutputBytes: limits.outputBytes, maxRuntimeMs: limits.runtimeMs, maxResourceUnits: limits.resourceUnits };
    const provider = { providerId: mockDestination.provider, endpointId: mockDestination.model,
      accountId: mockDestination.account, retentionRevision: mockDestination.retention };
    const displayBinding = { actor, originHarnessId: scope.originHarness, originSessionId: scope.originSession,
      originEpochId: scope.originEpoch, executorId: scope.executorHarness, targetThreadId: scope.executorThread,
      targetEpochId: scope.executorEpoch, workstreamId: scope.workstream, attemptId: scope.attempt, parentAttemptId: null,
      repositoryId: "fixture-repo", worktreeId: scope.checkout, checkoutRevision: scope.revision,
      snapshotId: "fixture-snapshot", snapshotBytes: exactUtf8(raw), purposeId: scope.purpose };
    let osContext: CurrentFixtureOsContext | null = null;
    const osVerifier = createFixtureOsReceiptVerifier({ expectedIdentity: { actor, verifierAudience: audience, publicKey: signer.publicKey },
      getCurrent: () => osContext, now: () => now });
    // Only the parent can create this short-lived mapping from a successful fixture observation
    // to the exact SQLite decision. This is an adapter for the test, not a production trust rule.
    const accepted = new WeakMap<object, string>();
    const leases = new LocalReviewLeases(db, { now: () => now, observe: () => authority,
      verifyDecision: (expected, proof) => typeof proof === "object" && proof !== null && accepted.get(proof) === sortedJson(expected) });
    const sink: string[] = [];
    const broker = new OpenAILoopbackBroker(leases, mock, { dispatchKey: dispatchSigner.publicKey,
      localResultKey: localSigner.publicKey, privateLocalSink: text => { sink.push(text); return true; } });
    let nativeCalls = 0;
    function runNative(mode: "--format-challenge" | "--verify-receipt", input: object) {
      assert.ok(helper);
      nativeCalls++;
      const command = spawnSync(helper, [mode], { input: sortedJson(input), encoding: "utf8", env: {}, timeout: 6_000 });
      assert.ifError(command.error);
      assert.equal(command.status, 0, command.stderr);
      return JSON.parse(command.stdout);
    }
    function applyDecision(decision: LocalDecision, action: FixtureOsReceipt["decision"]) {
      const isLease = decision.kind === "review_lease";
      assert.deepEqual(decision.preview, isLease ? null : preview.exact);
      const confirmScope: ConfirmScope = isLease
        ? { action: "review_lease", binding: displayBinding, limits: displayLimits, capability: "read_only_no_tools", proposedProvider: provider }
        : { action: "review_egress", binding: displayBinding, limits: displayLimits, leaseId: decision.leaseId,
          inputClassId: scope.inputClass, provider };
      const seed: FixtureChallengeInput = { mode: "fixture_only", challengeId: decision.challengeId, nonce: `fixture-${randomUUID()}`,
        verifierAudience: audience, actor, policy, consentSequence: authority.consentSequence,
        issuedAtMs: now - 1, expiresAtMs: decision.expiresAtMs, scope: confirmScope };
      const challenge: ConfirmChallenge = { ...seed, display: createFixtureDecisionDisplay(seed) };
      const display = prepareOsConfirmation(challenge);
      assert.ok(display);
      assert.deepEqual(runNative("--format-challenge", challenge), display);
      const { mode, challengeId, nonce } = seed;
      const { statementDigest, previewDigest } = display;
      const body = ["align-confirm-os-receipt-fixture/v1", mode, challengeId, nonce, statementDigest, previewDigest, action, now].join("\0");
      const receipt: FixtureOsReceipt = { mode, challengeId, nonce, statementDigest, previewDigest, decision: action,
        decidedAtMs: now, signatureHex: sign(null, Buffer.from(body), signer.privateKey).toString("hex") };
      assert.deepEqual(runNative("--verify-receipt", { challenge, publicKeyHex, receipt }),
        { authority: "none", mode: "fixture_only", signatureMatchesStatement: true });
      osContext = { scopeOwner: actor, scope: confirmScope, policy, consentSequence: authority.consentSequence };
      const observation = osVerifier.verify(challenge, receipt);
      assert.equal(osVerifier.verify(challenge, receipt), null);
      osContext = null;
      assert.equal(observation?.action, confirmScope.action);
      assert.equal(observation?.kind, action === "approve" ? "fixture_approved" : "fixture_cancelled");
      const proof = Object.freeze({});
      if (observation?.kind === "fixture_approved") accepted.set(proof, sortedJson(decision));
      try { return isLease ? leases.activate(decision.leaseId, proof) : leases.authorizeEgress(decision.leaseId, proof); }
      finally { accepted.delete(proof); }
    }

    const hello = await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture-parent", version: "1" } });
    assert.equal(hello.protocolVersion, "2025-06-18");
    mcp.ready();
    assert.deepEqual((await mcp.rpc("tools/list")).tools.map((tool: { name: string }) => tool.name),
      ["align_review_prepare", "align_review_poll"]);
    const { structuredContent: draft } = await mcp.tool("align_review_prepare");
    const reviewId = draft.review_id;
    assert.match(reviewId, /^[\da-f-]{36}$/);
    assert.deepEqual(draft, { mode: "synthetic_local", review_id: reviewId, draft: "prepared", grants_authority: false });
    const poll = async (expected: object) => {
      const result = await mcp.tool("align_review_poll", { review_id: reviewId });
      const content = { ...draft, status: expected };
      assert.deepEqual({ ...result, content: result.content.map((part: { type: string; text: string }) =>
        ({ ...part, text: JSON.parse(part.text) })) }, { structuredContent: content, content: [{ type: "text", text: content }] });
    };
    const hidden = { issuer: white.notChecked, broker: white.notChecked, relay: white.notChecked };
    await poll({ verifier: white.unavailable, lease: white.unavailable, ...hidden });
    for (const name of ["align_review_approve", "align_review_dispatch"]) {
      const refused = await mcp.tool(name);
      assert.equal(refused.isError, true);
      assert.deepEqual(JSON.parse(refused.content[0].text), { error: "tool_unavailable" });
    }
    assert.equal(nativeCalls, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM local_fixture_lease").get()?.n, 0);
    assert.deepEqual(mock.evidence(), { requests: 0, exact: null });

    const lease = leases.prepare(scope, limits);
    assert.ok(lease);
    const leaseId = lease.leaseId;
    let revision = 0;
    // The IPC message is a push of enums/revisions after explicit test actions. Poll never requests a refresh.
    async function publish(verifier: NonNullable<Snapshot["verifier"]>["state"], issuer?: NonNullable<Snapshot["issuer"]>["state"]) {
      const status = broker.status(leaseId);
      assert.ok(status);
      const brokerState = status.send === "unknown" ? "send_unknown" : status.phase === "local_result_redeemed" ? "result_available"
        : status.phase === "awaiting_local_result" ? "sent" : status.phase === "no_send" ? "not_sent" : null;
      revision++;
      await mcp.publish(reviewId, { verifier: { state: verifier, revision }, lease: { state: status.state, revision },
        issuer: issuer ? { state: issuer, revision } : null, broker: brokerState ? { state: brokerState, revision } : null, relay: null });
    }
    const leaseReceipt = outcome === "cancel" ? "cancel" : "approve";
    assert.equal(applyDecision(lease, leaseReceipt), outcome !== "cancel");
    assert.equal(leases.egressContext(leaseId), null);
    assert.deepEqual(mock.evidence(), { requests: 0, exact: null });
    if (outcome === "cancel") {
      assert.equal(nativeCalls, 2);
      assert.equal(broker.prepareEgress(leaseId, preview), null);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM local_fixture_consumed").get()?.n, 0);
      await publish("cancelled");
      await poll({ verifier: confirmed("cancelled"), lease: confirmed("prepared"), ...hidden });
      await mcp.close();
      return;
    }
    await publish("lease_confirmation_observed");
    await poll({ verifier: confirmed("lease_confirmation_observed"), lease: confirmed("active"), ...hidden });
    const author = broker.prepareEgress(leaseId, preview);
    assert.ok(author);
    assert.notEqual(author.challengeId, lease.challengeId);
    assert.equal(applyDecision(author, "approve"), true);
    assert.equal(nativeCalls, 4);
    const context = leases.egressContext(leaseId);
    assert.ok(context);
    assert.deepEqual(context.exact, preview.exact);
    await publish("author_confirmation_observed", "not_issued");
    const afterAuthor = { verifier: confirmed("author_confirmation_observed"), lease: confirmed("active"), relay: white.unavailable };
    await poll({ ...afterAuthor, issuer: confirmed("not_issued"), broker: white.unavailable });

    const budget = { inputBytes: preview.exact.byteLength, outputBytes: 64, runtimeMs: 8_000, resourceUnits: 1 };
    const issuer = createExactGrantIssuer("dispatch", dispatchSigner.privateKey, claim => authority.authorEgressAllowed &&
      claim.context.authorDecisionId === author.challengeId && claim.context.policyRevision === authority.policyRevision &&
      claim.context.consentSequence === authority.consentSequence);
    const grant = issuer.issue({ kind: "dispatch", audience: loopbackGrantAudiences.dispatch, context, budget }, now);
    assert.ok(grant);
    await publish("author_confirmation_observed", "issued");
    await poll({ ...afterAuthor, issuer: confirmed("issued"), broker: white.unavailable });
    assert.equal(mock.evidence().requests, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM local_fixture_consumed WHERE kind = 'dispatch'").get()?.n, 0);
    assert.deepEqual(await broker.dispatch(leaseId, preview, grant, budget), outcome === "complete"
      ? { send: "sent", result: "awaiting_local_redemption" } : { send: "unknown", result: "none" });
    assert.deepEqual(mock.evidence(), { requests: 1, exact: preview.exact });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM local_fixture_consumed WHERE kind = 'dispatch'").get()?.n, 1);
    assert.equal(broker.status(leaseId)?.turns, 1);
    const postSend = { ...afterAuthor, lease: confirmed(outcome === "complete" ? "active" : "invalidated"), issuer: confirmed("consumed") };
    await publish("author_confirmation_observed", "consumed");
    const sentState = outcome === "complete" ? "sent" : "send_unknown";
    await poll({ ...postSend, broker: confirmed(sentState) });
    assert.deepEqual(sink, []);
    if (outcome === "complete") {
      const claim = broker.localResultClaim(leaseId);
      assert.ok(claim);
      const redeemer = createExactGrantIssuer("local_result", localSigner.privateKey, candidate => authority.localResultAllowed &&
        candidate.context.consentSequence === authority.consentSequence);
      const redemption = redeemer.issue(claim, now);
      assert.ok(redemption);
      assert.equal(broker.useLocalResult(leaseId, redemption), true);
      assert.deepEqual(sink, ["fixture review: blue square"]);
      await publish("author_confirmation_observed", "consumed");
      await poll({ ...postSend, broker: confirmed("result_available") });
    } else assert.equal(broker.localResultClaim(leaseId), null);
    assert.equal(broker.useCloudResult(), false);
    assert.deepEqual(await broker.dispatch(leaseId, preview, grant, budget), { send: "no_send", result: "none" });
    assert.equal(mock.evidence().requests, 1);
    assert.equal(broker.concludeLocalReview(leaseId), true);
    await publish("author_confirmation_observed", "consumed");
    await poll({ ...postSend, lease: confirmed(outcome === "complete" ? "ended" : "invalidated"),
      broker: confirmed(outcome === "complete" ? "result_available" : sentState) });
    assert.equal(nativeCalls, 4);
    await mcp.close();
  });
}
