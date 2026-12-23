import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";
import { DEFAULT_LIMITS } from "../../src/supervision/v3/config.ts";
import {
  acceptDecision, consumeOnceRule, createChallenge, currentEnrollment, decisionCovers, enroll, findRule, listRules, requestDecision,
  requestRule, revokeRules, ruleStillValid,
} from "../../src/supervision/v3/rules.ts";
import {
  challengeIdFor, changeScope, enrollScope, enrollStatement, isSafeStatement, itemHash, limitScope, personRuleStatement, raiseLimitStatement,
  contentNonce, relayItem, repoRuleStatement, resumeScope, resumeStatement, ruleScope, scopeChallengeId, scopeStatement, standingLimitStatement, turnOnScope,
  turnOnStatement,
} from "../../src/supervision/v3/statement.ts";
import type { DecisionScope } from "../../src/supervision/v3/statement.ts";
import { bumpPolicyRev, openV3Store, policyRev } from "../../src/supervision/v3/store.ts";
import type { V3Db } from "../../src/supervision/v3/store.ts";
import type {
  Challenge, DecisionPayload, Destination, EnrollOutcome, HelperPort, RepoRuleBinding, RuleRecord, SignedDecision, V3Config,
} from "../../src/supervision/v3/types.ts";
import { mustEnroll, softwareHelper } from "./v3-support/software-helper.ts";
import type { SoftwareHelper } from "./v3-support/software-helper.ts";

// Every time in this file is explicit. Nothing reads the real clock, the real home directory or a real key.
const T0 = Date.parse("2026-12-04T10:00:00.000Z");
const DESTINATION: Destination = Object.freeze({
  provider: "openai", host: "api.openai.com", path: "/v1/responses", account: "synthetic test key", model: "synthetic-model",
  retention: "store=false",
});
const BINDING = canonicalJson({ destination: DESTINATION, actions: ["review", "change"], returnTo: ["claude-code"], key: "0123456789ab" });
const STATEMENT = "Repository: example (/synthetic/example)\nCodex may review and edit this repository.";
/** What the decisions in this file are for, unless a test says otherwise: the rule for repo-id-1 with BINDING. */
const SCOPE: DecisionScope = Object.freeze({ what: ruleScope("repo", "repo-id-1", BINDING), item: null });
const OTHER_SCOPE: DecisionScope = Object.freeze({ what: changeScope({ repoId: "repo-id-1", files: ["a.ts"] }), item: null });

interface Fixture { db: V3Db; cfg: V3Config; clock: { now: number }; helper: SoftwareHelper; home: string }

function fixture(): Fixture {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-rules-test-")), "v3");
  const clock = { now: T0 };
  const cfg: V3Config = Object.freeze({
    home, destination: DESTINATION, limits: DEFAULT_LIMITS,
    prices: Object.freeze({ inputPicoPerToken: 1, outputPicoPerToken: 1, assumed: false }), now: () => clock.now,
  });
  return { db: openV3Store(home), cfg, clock, helper: softwareHelper(() => clock.now), home };
}

async function enrolled(): Promise<Fixture> {
  const f = fixture();
  await mustEnroll(f.db, f.cfg, f.helper);
  return f;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function repoRule(over: Partial<Parameters<typeof requestRule>[3]> = {}): Parameters<typeof requestRule>[3] {
  return { kind: "repo", subject: "repo-id-1", binding: BINDING, statement: STATEMENT, ...over };
}

/** A decision for a freshly issued challenge, for calling acceptDecision directly. */
async function decided(f: Fixture, over: Partial<Parameters<typeof createChallenge>[2]> = {}): Promise<{ challenge: Challenge; decision: SignedDecision }> {
  const challenge = createChallenge(f.db, f.cfg, { kind: "repo_rule", statement: STATEMENT, choices: ["always", "once"], scope: SCOPE, ...over });
  const outcome = await f.helper.decide(challenge);
  assert.equal(outcome.status, "decided");
  if (outcome.status !== "decided") throw new Error("unreachable");
  return { challenge, decision: outcome.decision };
}

/** A software key that signs any payload it is handed, for decisions the scripted double would never produce. */
function rawSigner(): { port: HelperPort; deviceId: string; publicKeyX963: string; signPayload: (payload: Record<string, unknown>) => SignedDecision } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const publicKeyX963 = x963.toString("base64");
  const deviceId = createHash("sha256").update(x963).digest("hex").slice(0, 32);
  return {
    deviceId, publicKeyX963,
    port: {
      // Approves its own enrollment, as the scripted double does, and decides nothing after that.
      enroll: async challenge => ({ status: "enrolled", deviceId, publicKeyX963, decision: signPayload(payloadFor(challenge, deviceId)) }),
      decide: async () => ({ status: "unavailable" }),
    },
    signPayload,
  };
  function signPayload(payload: Record<string, unknown>): SignedDecision {
    const text = canonicalJson(payload);
    return { payload: text, signature: sign("sha256", Buffer.from(text, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64") };
  }
}

function payloadFor(challenge: Challenge, deviceId: string, over: Partial<DecisionPayload> = {}): Record<string, unknown> {
  return {
    v: 1, kind: challenge.kind, challenge_id: challenge.id, nonce: challenge.nonce, statement_sha256: challenge.statementSha256,
    decision: "always", device_id: deviceId, policy_rev: challenge.policyRev, decided_at: challenge.issuedAt + 1_000,
    helper_version: "raw-test-signer", ...over,
  };
}

function consumedAt(db: V3Db, id: string): number | null | undefined {
  return (db.prepare("SELECT consumed_at FROM v3_challenges WHERE id = ?").get(id) as { consumed_at: number | null } | undefined)?.consumed_at;
}

function ruleRows(db: V3Db): { id: string; scope: string; used_at: number | null; revoked_at: number | null; revoke_reason: string | null }[] {
  return db.prepare("SELECT id, scope, used_at, revoked_at, revoke_reason FROM v3_rules ORDER BY created_at, rowid").all() as
    { id: string; scope: string; used_at: number | null; revoked_at: number | null; revoke_reason: string | null }[];
}

function openConversation(db: V3Db, id: string, ruleId: string): void {
  db.prepare(`INSERT INTO v3_conversations(id, rule_id, repo_id, harness, session, kind, opened_at, expires_at, last_at, max_turns, state)
    VALUES (?, ?, 'repo-id-1', 'synthetic-test', 'session-1', 'review', ?, ?, ?, 20, 'open')`).run(id, ruleId, T0, T0 + 60_000, T0);
}

// ---- Enrollment ------------------------------------------------------------------------------------------------

test("enroll shows one window, and stores the approval key the person approved there", async () => {
  const f = fixture();
  assert.equal(currentEnrollment(f.db), null);
  const enrollment = await enroll(f.db, f.cfg, f.helper);
  assert.deepEqual(enrollment, { deviceId: f.helper.deviceId, publicKeyX963: f.helper.publicKeyX963, enrolledAt: T0 });
  assert.deepEqual(currentEnrollment(f.db), enrollment);
  assert.equal(policyRev(f.db), 1, "a first enrollment replaces nothing");
  assert.equal(fs.statSync(path.join(f.home, "state.db")).mode & 0o777, 0o600);

  // One window, of the enrollment kind, with the one choice, and it says what is being created.
  assert.equal(f.helper.enrollments.length, 1);
  assert.equal(f.helper.calls.length, 0);
  const shown = f.helper.enrollments[0];
  assert.equal(shown.kind, "enroll");
  assert.deepEqual(shown.choices, ["always"]);
  assert.equal(shown.statement, enrollStatement());
  assert.deepEqual(shown.statement.split("\n"), [
    "Create the approval key for Align on this Mac.",
    "The key stays in this Mac's Secure Enclave and cannot be copied.",
    "Align asks for Touch ID or your password each time the key is used.",
    "A key that was here before stops working, and every rule approved with it ends.",
  ]);
  assert.equal(shown.expiresAt - shown.issuedAt, DEFAULT_LIMITS.challengeMs);
  assert.equal(shown.id, scopeChallengeId(shown.nonce, { what: enrollScope(), item: null }));
  // The window's challenge was used up by the enrollment.
  assert.equal(consumedAt(f.db, shown.id), T0);
});

test("an enrollment window that is closed, runs out or cannot be shown creates no key", async () => {
  const f = fixture();
  for (const [answer, code] of [["cancel", "decision_cancelled"], ["timeout", "decision_expired"], ["unavailable", "not_enrolled"]] as const) {
    f.helper.scriptEnroll(answer);
    assert.equal(await enroll(f.db, f.cfg, f.helper), code, answer);
  }
  const throws: HelperPort = { enroll: async () => { throw new Error("spawn failed"); }, decide: async () => ({ status: "unavailable" }) };
  assert.equal(await enroll(f.db, f.cfg, throws), "not_enrolled");
  assert.equal(currentEnrollment(f.db), null);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_enrollment").get() as { n: number }).n, 0);
  // Each window's challenge is finished, so an answer that turns up later is too late.
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_challenges WHERE consumed_at IS NULL").get() as { n: number }).n, 0);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_challenges WHERE kind = 'enroll'").get() as { n: number }).n, 4);
});

test("enroll stores a key only when that key signed the enrollment window that was just shown", async () => {
  const f = await enrolled();
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
  const before = currentEnrollment(f.db);
  const signer = rawSigner();
  const other = rawSigner();
  const decide: HelperPort["decide"] = async () => ({ status: "unavailable" });
  const port = (answer: (challenge: Challenge) => unknown): HelperPort => ({ enroll: async challenge => await answer(challenge) as EnrollOutcome, decide });
  const enrolledWith = (challenge: Challenge, over: Partial<DecisionPayload> = {}, by = signer): EnrollOutcome => ({
    status: "enrolled", deviceId: signer.deviceId, publicKeyX963: signer.publicKeyX963,
    decision: by.signPayload(payloadFor(challenge, signer.deviceId, over)),
  });
  // An enrollment that was approved once, kept, and offered again for a later window.
  const kept: { outcome: EnrollOutcome | null } = { outcome: null };
  const earlier = fixture();
  assert.equal(typeof await enroll(earlier.db, earlier.cfg, port(challenge => (kept.outcome = enrolledWith(challenge)))), "object");
  assert.equal(kept.outcome?.status, "enrolled");

  const refused: [string, (challenge: Challenge) => unknown][] = [
    ["no answer", () => null],
    ["a key and no decision", () => ({ status: "enrolled", deviceId: signer.deviceId, publicKeyX963: signer.publicKeyX963 })],
    ["the old answer with no decision", () => ({ deviceId: signer.deviceId, publicKeyX963: signer.publicKeyX963 })],
    ["an id that is not the key's", challenge => ({ ...enrolledWith(challenge), deviceId: "0".repeat(32) })],
    ["bytes that are not a key", challenge => ({ ...enrolledWith(challenge), publicKeyX963: "AAAA" })],
    ["a decision signed by another key", challenge => enrolledWith(challenge, {}, other)],
    ["a decision signed by the key in use now", async challenge => {
      const signed = await f.helper.decide(challenge);
      return { ...enrolledWith(challenge), decision: signed.status === "decided" ? signed.decision : null };
    }],
    ["the key in use now, enrolling itself again with a decision for an earlier window", async challenge => {
      const stale = createChallenge(f.db, f.cfg, { kind: "enroll", statement: challenge.statement, choices: ["always"], scope: { what: enrollScope(), item: null } });
      const signed = await f.helper.decide(stale);
      return { status: "enrolled", deviceId: f.helper.deviceId, publicKeyX963: f.helper.publicKeyX963, decision: signed.status === "decided" ? signed.decision : null };
    }],
    ["a decision for an earlier enrollment window", () => kept.outcome],
    ["a decision of another kind", challenge => enrolledWith(challenge, { kind: "repo_rule" })],
    ["a decision for one time only", challenge => enrolledWith(challenge, { decision: "once" })],
    ["a decision for another statement", challenge => enrolledWith(challenge, { statement_sha256: sha256Hex("Another statement.") })],
    ["a decision naming another device", challenge => enrolledWith(challenge, { device_id: other.deviceId })],
    ["a decision under another policy revision", challenge => enrolledWith(challenge, { policy_rev: challenge.policyRev + 1 })],
    ["a decision with another nonce", challenge => enrolledWith(challenge, { nonce: "f".repeat(32) })],
    ["a decision dated after the window closed", challenge => enrolledWith(challenge, { decided_at: challenge.expiresAt + 1 })],
  ];
  for (const [name, answer] of refused) {
    const result = await enroll(f.db, f.cfg, port(answer));
    assert.equal(typeof result, "string", name);
    // Nothing moved: the key in use, its rule and the policy revision are as they were.
    assert.deepEqual(currentEnrollment(f.db), before, name);
    assert.equal(ruleStillValid(f.db, rule.id), true, name);
    assert.equal(policyRev(f.db), 1, name);
  }
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_enrollment").get() as { n: number }).n, 1);
  // Every enrollment window above is finished. The one challenge still open is the stale one a case made itself.
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_challenges WHERE kind = 'enroll' AND consumed_at IS NULL").get() as { n: number }).n, 1);

  // The same key, signing the window it was shown, is enrolled, and that replaces the key in use.
  const made = await enroll(f.db, f.cfg, port(challenge => enrolledWith(challenge)));
  assert.deepEqual(made, { deviceId: signer.deviceId, publicKeyX963: signer.publicKeyX963, enrolledAt: T0 });
  assert.equal(ruleStillValid(f.db, rule.id), false);
  assert.equal(policyRev(f.db), 2);
});

test("the key in use cannot sign an enrollment, and an enrollment challenge is never an ordinary decision", async () => {
  const f = await enrolled();
  const never = (): never => { throw new Error("onAccept must not run"); };
  const challenge = createChallenge(f.db, f.cfg, { kind: "enroll", statement: enrollStatement(), choices: ["always"], scope: { what: enrollScope(), item: null } });
  // The scripted double signs whatever it is shown. The real helper refuses an enroll challenge in --decide.
  const outcome = await f.helper.decide(challenge);
  assert.equal(outcome.status, "decided");
  if (outcome.status !== "decided") return;
  assert.equal(acceptDecision(f.db, challenge, outcome.decision, T0 + 1, never), "decision_invalid");
  assert.equal(consumedAt(f.db, challenge.id), null);
  assert.equal(decisionCovers(f.db, "enroll", { what: enrollScope(), item: null }, outcome.decision), true, "the signature itself is good");
  assert.equal(policyRev(f.db), 1);
  assert.equal(currentEnrollment(f.db)?.deviceId, f.helper.deviceId);
});

test("currentEnrollment is null when the stored key does not match its id or two keys are live", async () => {
  const f = await enrolled();
  const other = softwareHelper(() => T0);
  f.db.prepare("UPDATE v3_enrollment SET public_key = ?").run(other.publicKeyX963);
  assert.equal(currentEnrollment(f.db), null);
  f.db.prepare("UPDATE v3_enrollment SET public_key = ?").run(f.helper.publicKeyX963);
  assert.ok(currentEnrollment(f.db));
  f.db.prepare("INSERT INTO v3_enrollment(device_id, public_key, enrolled_at) VALUES (?, ?, ?)").run(other.deviceId, other.publicKeyX963, T0);
  assert.equal(currentEnrollment(f.db), null);
});

// ---- Challenges ------------------------------------------------------------------------------------------------

test("createChallenge issues a fresh, stored challenge bound to the statement and the policy revision", async () => {
  const f = await enrolled();
  bumpPolicyRev(f.db);
  f.clock.now = T0 + 5_000;
  const challenge = createChallenge(f.db, f.cfg, {
    kind: "repo_rule", statement: STATEMENT, choices: ["always", "once"], detail: "exact content", scope: SCOPE,
  });
  assert.match(challenge.id, /^ch_[0-9a-f]{64}$/);
  assert.match(challenge.salt, /^[0-9a-f]{32}$/);
  // The nonce is a commitment to the salt and to the exact content, so what is signed names the content.
  assert.equal(challenge.nonce, contentNonce(challenge.salt, "exact content"));
  assert.notEqual(challenge.nonce, contentNonce(challenge.salt, undefined));
  // The id is a commitment to the nonce and to what the decision is for. Nothing else produces it.
  assert.equal(challenge.id, scopeChallengeId(challenge.nonce, SCOPE));
  assert.notEqual(challenge.id, scopeChallengeId(challenge.nonce, OTHER_SCOPE));
  assert.notEqual(challenge.id, scopeChallengeId(challenge.nonce, { ...SCOPE, item: "one request" }));
  assert.deepEqual({ ...challenge, id: "", nonce: "", salt: "" }, {
    v: 1, id: "", nonce: "", salt: "", kind: "repo_rule", issuedAt: T0 + 5_000, expiresAt: T0 + 5_000 + DEFAULT_LIMITS.challengeMs, policyRev: 2,
    statement: STATEMENT, statementSha256: sha256Hex(STATEMENT), detail: "exact content", choices: ["always", "once"],
  });
  assert.deepEqual({ ...f.db.prepare("SELECT * FROM v3_challenges WHERE id = ?").get(challenge.id) }, {
    id: challenge.id, kind: "repo_rule", nonce: challenge.nonce, statement_sha256: sha256Hex(STATEMENT), policy_rev: 2,
    issued_at: T0 + 5_000, expires_at: T0 + 5_000 + DEFAULT_LIMITS.challengeMs, consumed_at: null,
  });
  const second = createChallenge(f.db, f.cfg, { kind: "scope", statement: STATEMENT, choices: ["once", "once"], scope: SCOPE });
  assert.notEqual(second.id, challenge.id, "the same scope with a fresh nonce is a different challenge");
  assert.notEqual(second.nonce, challenge.nonce);
  assert.deepEqual(second.choices, ["once"]);
  assert.equal("detail" in second, false);
});

test("createChallenge refuses input that could never be approved", async () => {
  const f = await enrolled();
  const base = { kind: "repo_rule", statement: STATEMENT, choices: ["always"], scope: SCOPE } as const;
  const bad: [string, object][] = [
    ["an unknown kind", { ...base, kind: "anything" }], ["no choices", { ...base, choices: [] }],
    ["nothing said about what the decision is for", { ...base, scope: undefined }], ["a scope that is not text", { ...base, scope: { what: 5, item: null } }],
    ["an item that is not text", { ...base, scope: { what: "x", item: 5 } }],
    ["an unknown choice", { ...base, choices: ["always", "forever"] }], ["an empty statement", { ...base, statement: "" }],
    ["a direction override in the statement", { ...base, statement: "Send to \u202eelif" }],
    ["a carriage return in the statement", { ...base, statement: "one\r\ntwo" }], ["a tab in the statement", { ...base, statement: "a\tb" }],
    ["a lone surrogate in the statement", { ...base, statement: "a\ud800b" }], ["detail that is not text", { ...base, detail: 5 }],
  ];
  for (const [name, input] of bad) {
    assert.throws(() => createChallenge(f.db, f.cfg, input as Parameters<typeof createChallenge>[2]), TypeError, name);
  }
  // The one challenge in the store is the enrollment window of the fixture.
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_challenges WHERE kind <> 'enroll'").get() as { n: number }).n, 0);
});

test("resuming and turning on again are decisions of their own, signed for what they end", async () => {
  const f = await enrolled();
  assert.deepEqual(turnOnStatement().split("\n"), [
    "Turn Align on for this computer.",
    "Your coding apps can then ask Codex to review or change code.",
    "Each repository and each person still needs your approval first.",
  ]);
  assert.deepEqual(resumeStatement().split("\n"), [
    "Resume Align on this computer.",
    "New requests can start again under the rules you already approved.",
    "Requests that were held stay held until you release each one.",
  ]);
  for (const statement of [enrollStatement(), turnOnStatement(), resumeStatement()]) assert.equal(isSafeStatement(statement), true);

  const pause = { what: resumeScope({ since: "2026-12-04T10:00:00.000Z" }), item: null };
  const made = await requestDecision(f.db, f.cfg, f.helper, { kind: "resume", statement: resumeStatement(), scope: pause });
  assert.equal(typeof made, "object");
  if (typeof made === "string") return;
  const shown = f.helper.calls.at(-1)!;
  assert.equal(shown.kind, "resume");
  assert.deepEqual(shown.choices, ["always"]);
  assert.equal(made.payload.kind, "resume");
  // The approval is for that pause. It is not one for a later pause, for turning v3 on, or for anything else.
  assert.equal(decisionCovers(f.db, "resume", pause, made.signed), true);
  const others: [string, DecisionScope, Parameters<typeof decisionCovers>[1]][] = [
    ["a later pause", { what: resumeScope({ since: "2026-12-04T11:00:00.000Z" }), item: null }, "resume"],
    ["turning v3 on", { what: turnOnScope(), item: null }, "resume"],
    ["a new approval key", { what: enrollScope(), item: null }, "enroll"],
    ["a spending limit", pause, "raise_limit"],
    ["a repository", SCOPE, "repo_rule"],
  ];
  for (const [name, scope, kind] of others) assert.equal(decisionCovers(f.db, kind, scope, made.signed), false, name);
  assert.notEqual(resumeScope({ since: "a" }), turnOnScope());
  // A window that is closed gives no decision, and requestDecision still takes no other kind.
  f.helper.script("cancel");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, { kind: "resume", statement: resumeStatement(), scope: pause }), "decision_cancelled");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, { kind: "enroll" as "resume", statement: enrollStatement(), scope: pause }), "decision_invalid");
});

// ---- Requesting and finding rules ------------------------------------------------------------------------------

test("requestRule shows one window, stores the rule, and findRule returns it", async () => {
  const f = await enrolled();
  f.clock.now = T0 + 2_000;
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule({ detail: "exact content" }));
  assert.equal(typeof rule, "object");
  if (typeof rule === "string") return;
  assert.match(rule.id, /^r_[0-9a-f]{32}$/);
  assert.deepEqual(rule, {
    id: rule.id, kind: "repo", subject: "repo-id-1", binding: BINDING, item: null, scope: "always", createdAt: T0 + 2_000,
  } satisfies RuleRecord);
  assert.deepEqual(findRule(f.db, "repo", "repo-id-1", BINDING), rule);
  assert.deepEqual(listRules(f.db), [rule]);
  assert.equal(ruleStillValid(f.db, rule.id), true);

  assert.equal(f.helper.calls.length, 1, "exactly one window");
  const shown = f.helper.calls[0];
  assert.equal(shown.kind, "repo_rule");
  assert.equal(shown.statement, STATEMENT);
  assert.equal(shown.detail, "exact content");
  assert.deepEqual(shown.choices, ["always", "once"]);
  assert.equal(consumedAt(f.db, shown.id), T0 + 2_000);

  const stored = f.db.prepare("SELECT * FROM v3_rules WHERE id = ?").get(rule.id) as Record<string, unknown>;
  assert.equal(stored.statement_sha256, sha256Hex(STATEMENT));
  assert.equal(stored.device_id, f.helper.deviceId);
  assert.equal(stored.policy_rev, 1);
  assert.equal(stored.used_at, null);
  assert.equal(stored.revoked_at, null);
  assert.equal(JSON.parse(stored.decision_payload as string).challenge_id, shown.id);
  assert.equal(shown.id, scopeChallengeId(shown.nonce, SCOPE), "the window's challenge commits to this repository and this binding");
  assert.equal(stored.item, null);
  assert.equal(policyRev(f.db), 1, "creating a rule does not change the policy revision");
});

test("a person rule is requested with the person_rule kind and found by its own subject and binding", async () => {
  const f = await enrolled();
  const { statement, binding } = personRuleStatement({ person: "Sam", workspace: "synthetic", direction: "receive", actions: ["review"], draftBranch: true });
  const subject = "synthetic\0Sam\0receive";
  const rule = await requestRule(f.db, f.cfg, f.helper, { kind: "person", subject, binding, statement, choices: ["always"] });
  assert.equal(typeof rule, "object");
  assert.equal(f.helper.calls[0].kind, "person_rule");
  assert.deepEqual(f.helper.calls[0].choices, ["always"]);
  assert.deepEqual(findRule(f.db, "person", subject, binding), rule);
  assert.equal(findRule(f.db, "repo", subject, binding), null);
  assert.equal(findRule(f.db, "person", "synthetic\0Sam\0send", binding), null);
});

test("cancel, timeout and an unavailable helper create nothing, and each call shows exactly one window", async () => {
  const f = await enrolled();
  f.helper.script("cancel", "timeout", "unavailable");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule()), "decision_cancelled");
  assert.equal(f.helper.calls.length, 1);
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule()), "decision_expired");
  assert.equal(f.helper.calls.length, 2);
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule()), "decision_invalid");
  assert.equal(f.helper.calls.length, 3);
  assert.deepEqual(ruleRows(f.db), []);
  assert.deepEqual(listRules(f.db), []);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  // A window that ended without a decision can never be answered later.
  for (const shown of f.helper.calls) assert.equal(consumedAt(f.db, shown.id), T0);

  assert.equal(typeof await requestRule(f.db, f.cfg, f.helper, repoRule()), "object");
  assert.equal(f.helper.calls.length, 4, "one more call, one more window");
  assert.equal(typeof await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-2" })), "object");
  assert.equal(f.helper.calls.length, 5);
});

test("without an enrollment nothing is shown and the answer is not_enrolled", async () => {
  const f = fixture();
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule()), "not_enrolled");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, { kind: "scope", statement: STATEMENT, scope: OTHER_SCOPE }), "not_enrolled");
  assert.equal(f.helper.calls.length, 0);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  assert.deepEqual(listRules(f.db), []);
  assert.equal(ruleStillValid(f.db, "r_missing"), false);
});

test("a helper that throws, or a request that cannot be shown, is refused without creating a rule", async () => {
  const f = await enrolled();
  const broken: HelperPort = { enroll: f.helper.enroll, decide: async () => { throw new Error("spawn failed"); } };
  assert.equal(await requestRule(f.db, f.cfg, broken, repoRule()), "decision_invalid");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule({ statement: "hidden \u202e text" })), "decision_invalid");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "" })), "decision_invalid");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule({ choices: [] })), "decision_invalid");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, { ...repoRule(), kind: "anything" as "repo" }), "decision_invalid");
  assert.equal(f.helper.calls.length, 0, "nothing that cannot be approved is shown");
  assert.deepEqual(ruleRows(f.db), []);
});

// ---- acceptDecision --------------------------------------------------------------------------------------------

test("a decision is accepted once: a replay is decision_consumed", async () => {
  const f = await enrolled();
  const { challenge, decision } = await decided(f);
  let ran = 0;
  const first = acceptDecision(f.db, challenge, decision, T0 + 1_000, payload => { ran++; return payload.decision; });
  assert.equal(typeof first, "object");
  if (typeof first === "string") return;
  assert.equal(first.value, "always");
  assert.equal(first.payload.challenge_id, challenge.id);
  assert.equal(first.payload.device_id, f.helper.deviceId);
  assert.equal(consumedAt(f.db, challenge.id), T0 + 1_000);
  assert.equal(acceptDecision(f.db, challenge, decision, T0 + 1_000, () => { ran++; }), "decision_consumed");
  assert.equal(acceptDecision(f.db, challenge, decision, T0 + 2_000, () => { ran++; }), "decision_consumed");
  assert.equal(ran, 1, "onAccept ran exactly once");
});

test("an edited statement, a wrong nonce, a wrong kind, another key and a stale policy revision are decision_invalid", async () => {
  const f = await enrolled();
  const { challenge, decision } = await decided(f);
  const never = (): never => { throw new Error("onAccept must not run"); };
  const at = T0 + 1_000;
  const edited = `${STATEMENT}\nCodex may also push to main.`;

  // The challenge handed back is not the one that was signed.
  assert.equal(acceptDecision(f.db, { ...challenge, statement: edited }, decision, at, never), "decision_invalid", "edited statement");
  assert.equal(acceptDecision(f.db, { ...challenge, statement: edited, statementSha256: sha256Hex(edited) }, decision, at, never),
    "decision_invalid", "edited statement with a matching hash");
  assert.equal(acceptDecision(f.db, { ...challenge, nonce: "0".repeat(32) }, decision, at, never), "decision_invalid", "wrong nonce");
  assert.equal(acceptDecision(f.db, { ...challenge, kind: "person_rule" }, decision, at, never), "decision_invalid", "wrong kind");
  assert.equal(acceptDecision(f.db, { ...challenge, id: `ch_${"0".repeat(64)}` }, decision, at, never), "decision_invalid", "wrong id");
  assert.equal(acceptDecision(f.db, { ...challenge, policyRev: 2 }, decision, at, never), "decision_invalid", "wrong policy revision");
  assert.equal(acceptDecision(f.db, { ...challenge, choices: ["once"] }, decision, at, never), "decision_invalid", "choice not offered");
  assert.equal(acceptDecision(f.db, { ...challenge, expiresAt: challenge.expiresAt + 60_000 }, decision, at, never), "decision_invalid",
    "a later expiry than the stored challenge");

  // The decision signs something other than this challenge.
  for (const [name, over] of [["nonce", { nonce: "1".repeat(32) }], ["kind", { kind: "scope" }], ["statement", { statement: edited, statementSha256: sha256Hex(edited) }],
    ["policy revision", { policyRev: 9 }], ["id", { id: `ch_${"2".repeat(64)}` }]] as [string, Partial<Challenge>][]) {
    const other = await f.helper.decide({ ...challenge, ...over });
    assert.equal(other.status, "decided");
    if (other.status !== "decided") return;
    assert.equal(acceptDecision(f.db, challenge, other.decision, at, never), "decision_invalid", `decision over another ${name}`);
  }

  // A decision from a key that is not the enrolled one, even though everything else matches.
  const stranger = softwareHelper(() => f.clock.now);
  const forged = await stranger.decide(challenge);
  assert.equal(forged.status, "decided");
  if (forged.status !== "decided") return;
  assert.equal(acceptDecision(f.db, challenge, forged.decision, at, never), "decision_invalid", "another key");

  // A tampered signature or payload.
  assert.equal(acceptDecision(f.db, challenge, { ...decision, payload: decision.payload.replace('"always"', '"once"') }, at, never), "decision_invalid");
  assert.equal(acceptDecision(f.db, challenge, { ...decision, signature: decision.signature.slice(0, -4) + "AAA=" }, at, never), "decision_invalid");
  assert.equal(acceptDecision(f.db, challenge, null as unknown as SignedDecision, at, never), "decision_invalid");
  assert.equal(acceptDecision(f.db, null as unknown as Challenge, decision, at, never), "decision_invalid");
  assert.equal(acceptDecision(f.db, challenge, decision, Number.NaN, never), "decision_invalid");

  // A challenge that was never issued by this store.
  const loose: Challenge = { ...challenge, id: `ch_${"3".repeat(64)}` };
  const looseDecision = await f.helper.decide(loose);
  assert.equal(looseDecision.status, "decided");
  if (looseDecision.status !== "decided") return;
  assert.equal(acceptDecision(f.db, loose, looseDecision.decision, at, never), "decision_invalid", "unknown challenge");

  // None of the refusals above consumed the challenge. The real decision is still good, until the policy moves on.
  assert.equal(consumedAt(f.db, challenge.id), null);
  bumpPolicyRev(f.db);
  assert.equal(acceptDecision(f.db, challenge, decision, at, never), "decision_invalid", "stale policy revision");
  assert.equal(consumedAt(f.db, challenge.id), null);
});

test("a choice the challenge did not offer is decision_invalid", async () => {
  const f = await enrolled();
  f.helper.script("always");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule({ choices: ["once"] })), "decision_invalid");
  assert.deepEqual(ruleRows(f.db), []);
  // The window has closed and its answer was refused, so that challenge can never be answered again.
  assert.equal(consumedAt(f.db, f.helper.calls[0].id), T0);
});

test("an expired challenge is decision_expired", async () => {
  const f = await enrolled();
  const never = (): never => { throw new Error("onAccept must not run"); };
  const { challenge, decision } = await decided(f);
  assert.equal(challenge.expiresAt, T0 + DEFAULT_LIMITS.challengeMs);
  assert.equal(acceptDecision(f.db, challenge, decision, challenge.expiresAt + 1, never), "decision_expired");
  assert.equal(acceptDecision(f.db, challenge, decision, challenge.expiresAt + 86_400_000, never), "decision_expired");
  assert.equal(consumedAt(f.db, challenge.id), null);
  // The last moment still counts.
  assert.equal(typeof acceptDecision(f.db, challenge, decision, challenge.expiresAt, () => true), "object");

  // The window itself timed out: requestRule reports the same code and stores nothing.
  f.helper.script("timeout");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule()), "decision_expired");
  // The person answered, but the answer reached the daemon after the deadline.
  const slow: HelperPort = {
    enroll: f.helper.enroll,
    decide: async challengeShown => {
      const outcome = await f.helper.decide(challengeShown);
      f.clock.now = challengeShown.expiresAt + 1;
      return outcome;
    },
  };
  assert.equal(await requestRule(f.db, f.cfg, slow, repoRule()), "decision_expired");
  assert.deepEqual(ruleRows(f.db), []);
});

test("a decision dated after the deadline or well before the challenge is decision_expired", async () => {
  const f = fixture();
  const signer = rawSigner();
  await mustEnroll(f.db, f.cfg, signer.port);
  const never = (): never => { throw new Error("onAccept must not run"); };
  const challenge = createChallenge(f.db, f.cfg, { kind: "repo_rule", statement: STATEMENT, choices: ["always"], scope: SCOPE });
  const sign = (over: Partial<DecisionPayload>): SignedDecision => signer.signPayload(payloadFor(challenge, signer.deviceId, over));
  assert.equal(acceptDecision(f.db, challenge, sign({ decided_at: challenge.expiresAt + 1 }), T0 + 1_000, never), "decision_expired");
  assert.equal(acceptDecision(f.db, challenge, sign({ decided_at: challenge.issuedAt - 5_001 }), T0 + 1_000, never), "decision_expired");
  // A device id that is not the enrolled key's id is refused even though the enrolled key signed it.
  assert.equal(acceptDecision(f.db, challenge, sign({ device_id: "0".repeat(32) }), T0 + 1_000, never), "decision_invalid");
  assert.equal(consumedAt(f.db, challenge.id), null);
  // A few seconds of clock rounding before the issue time is allowed.
  assert.equal(typeof acceptDecision(f.db, challenge, sign({ decided_at: challenge.issuedAt - 5_000 }), T0 + 1_000, () => true), "object");
});

test("when onAccept throws, nothing is consumed and nothing it wrote is kept", async () => {
  const f = await enrolled();
  const { challenge, decision } = await decided(f);
  const result = acceptDecision(f.db, challenge, decision, T0 + 1_000, () => {
    f.db.prepare("INSERT INTO v3_meta(key, value) VALUES ('written_in_on_accept', '1')").run();
    throw new Error("could not create the authority");
  });
  assert.equal(result, "decision_invalid");
  assert.equal(consumedAt(f.db, challenge.id), null);
  assert.equal(f.db.prepare("SELECT 1 FROM v3_meta WHERE key = 'written_in_on_accept'").get(), undefined);
  assert.equal(f.db.isTransaction, false);
  // The same decision can still be accepted once the caller's work succeeds.
  const again = acceptDecision(f.db, challenge, decision, T0 + 2_000, () => "stored");
  assert.equal(typeof again === "object" && again.value, "stored");
  assert.equal(consumedAt(f.db, challenge.id), T0 + 2_000);
});

test("acceptDecision refuses when it cannot open its own transaction, and when no key is enrolled", async () => {
  const f = await enrolled();
  const { challenge, decision } = await decided(f);
  f.db.exec("BEGIN IMMEDIATE");
  try {
    assert.equal(acceptDecision(f.db, challenge, decision, T0 + 1_000, () => true), "decision_invalid");
  } finally {
    f.db.exec("ROLLBACK");
  }
  assert.equal(consumedAt(f.db, challenge.id), null);
  f.db.prepare("UPDATE v3_enrollment SET revoked_at = ?").run(T0);
  assert.equal(acceptDecision(f.db, challenge, decision, T0 + 1_000, () => true), "not_enrolled");
});

// ---- Bindings, once rules, revocation --------------------------------------------------------------------------

test("a rule is found only for its exact subject and binding, so a changed destination asks again", async () => {
  const f = await enrolled();
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule());
  assert.equal(typeof rule, "object");
  const otherModel = canonicalJson({ destination: { ...DESTINATION, model: "another-model" }, actions: ["review", "change"], returnTo: ["claude-code"], key: "0123456789ab" });
  const otherApp = canonicalJson({ destination: DESTINATION, actions: ["review", "change"], returnTo: ["antigravity", "claude-code"], key: "0123456789ab" });
  assert.equal(findRule(f.db, "repo", "repo-id-1", otherModel), null);
  assert.equal(findRule(f.db, "repo", "repo-id-1", otherApp), null);
  assert.equal(findRule(f.db, "repo", "repo-id-1", `${BINDING} `), null);
  assert.equal(findRule(f.db, "repo", "repo-id-2", BINDING), null);
  assert.equal(findRule(f.db, "person", "repo-id-1", BINDING), null);
  assert.deepEqual(findRule(f.db, "repo", "repo-id-1", BINDING), rule);

  // Approving the new destination replaces the old standing rule without touching the policy revision.
  const replacement = await requestRule(f.db, f.cfg, f.helper, repoRule({ binding: otherModel }));
  assert.equal(typeof replacement, "object");
  assert.equal(f.helper.calls.length, 2);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  assert.deepEqual(findRule(f.db, "repo", "repo-id-1", otherModel), replacement);
  assert.deepEqual(ruleRows(f.db).map(r => r.revoke_reason), ["replaced", null]);
  assert.equal(policyRev(f.db), 1);
  assert.deepEqual(listRules(f.db), [replacement]);
  assert.equal(ruleStillValid(f.db, (rule as RuleRecord).id), false);
});

test("a once rule is found once and not again after consumeOnceRule", async () => {
  const f = await enrolled();
  f.helper.script("once");
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule());
  assert.equal(typeof rule, "object");
  if (typeof rule === "string") return;
  assert.equal(rule.scope, "once");
  assert.deepEqual(findRule(f.db, "repo", "repo-id-1", BINDING), rule);
  assert.deepEqual(listRules(f.db), [rule]);

  assert.equal(consumeOnceRule(f.db, rule.id, T0 + 3_000), true);
  assert.equal(ruleRows(f.db)[0].used_at, T0 + 3_000);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  assert.deepEqual(listRules(f.db), []);
  assert.equal(consumeOnceRule(f.db, rule.id, T0 + 4_000), false, "already used");
  assert.equal(ruleRows(f.db)[0].used_at, T0 + 3_000);
  assert.equal(consumeOnceRule(f.db, "r_missing", T0), false);
  assert.equal(policyRev(f.db), 1);

  // A standing rule is never consumed, and a once approval does not replace one.
  const standing = await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-2" }));
  assert.equal(typeof standing, "object");
  if (typeof standing === "string") return;
  assert.equal(consumeOnceRule(f.db, standing.id, T0), false);
  f.helper.script("once");
  const extra = await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-2" }));
  assert.equal(typeof extra, "object");
  assert.deepEqual(findRule(f.db, "repo", "repo-id-2", BINDING), standing, "the standing rule is preferred");
  assert.equal(ruleRows(f.db).filter(r => r.revoked_at !== null).length, 0);
});

test("a once rule stays valid for the one conversation that used it and for no second one", async () => {
  const f = await enrolled();
  f.helper.script("once");
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule());
  assert.equal(typeof rule, "object");
  if (typeof rule === "string") return;
  assert.equal(ruleStillValid(f.db, rule.id), true);
  openConversation(f.db, "c_1", rule.id);
  assert.equal(consumeOnceRule(f.db, rule.id, T0), true);
  assert.equal(ruleStillValid(f.db, rule.id), true, "its own conversation may finish");
  openConversation(f.db, "c_2", rule.id);
  assert.equal(ruleStillValid(f.db, rule.id), false, "a second conversation ends it");
});

test("revoking a rule bumps the policy revision and the rule is gone", async () => {
  const f = await enrolled();
  const first = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
  const second = await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-2" })) as RuleRecord;
  const person = await requestRule(f.db, f.cfg, f.helper, { kind: "person", subject: "w\0Sam\0send", binding: "{}", statement: STATEMENT }) as RuleRecord;
  assert.equal(listRules(f.db).length, 3);
  assert.equal(policyRev(f.db), 1);

  assert.equal(revokeRules(f.db, { kind: "repo", subject: "repo-id-1" }, "revoked_by_person", T0 + 9_000), 1);
  assert.equal(policyRev(f.db), 2);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  assert.equal(ruleStillValid(f.db, first.id), false);
  assert.deepEqual(listRules(f.db), [second, person]);
  const row = f.db.prepare("SELECT revoked_at, revoke_reason FROM v3_rules WHERE id = ?").get(first.id) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { revoked_at: T0 + 9_000, revoke_reason: "revoked_by_person" });

  // Nothing matched: no bump.
  assert.equal(revokeRules(f.db, { kind: "repo", subject: "repo-id-1" }, "revoked_by_person", T0 + 9_500), 0);
  assert.equal(revokeRules(f.db, { id: "r_missing" }, "revoked_by_person", T0 + 9_500), 0);
  assert.equal(revokeRules(f.db, { id: second.id, kind: "person" }, "revoked_by_person", T0 + 9_500), 0);
  assert.equal(policyRev(f.db), 2);

  assert.equal(revokeRules(f.db, { id: second.id }, "revoked_by_person", T0 + 10_000), 1);
  assert.equal(policyRev(f.db), 3);
  assert.deepEqual(listRules(f.db), [person]);
  // Several rules at once still bump once.
  await requestRule(f.db, f.cfg, f.helper, repoRule());
  await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-3" }));
  assert.equal(revokeRules(f.db, {}, "stopped", T0 + 11_000), 3);
  assert.equal(policyRev(f.db), 4);
  assert.deepEqual(listRules(f.db), []);
});

test("a revocation that cannot be written throws instead of reporting zero", async () => {
  const f = await enrolled();
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
  f.db.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => revokeRules(f.db, { id: rule.id }, "revoked_by_person", T0), /could not be revoked/);
  } finally {
    f.db.exec("ROLLBACK");
  }
  assert.throws(() => revokeRules(f.db, { id: rule.id }, "revoked_by_person", Number.NaN), TypeError);
  assert.equal(ruleStillValid(f.db, rule.id), true);
  assert.equal(policyRev(f.db), 1);
});

test("a decision issued before a revocation cannot create a rule after it", async () => {
  const f = await enrolled();
  const existing = await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-9" })) as RuleRecord;
  const revoking: HelperPort = {
    enroll: f.helper.enroll,
    decide: async challenge => {
      const outcome = await f.helper.decide(challenge);
      revokeRules(f.db, { id: existing.id }, "revoked_by_person", f.clock.now); // The policy changes while the window is open.
      return outcome;
    },
  };
  assert.equal(await requestRule(f.db, f.cfg, revoking, repoRule()), "decision_invalid");
  assert.deepEqual(listRules(f.db), []);
});

test("re-enrollment revokes every rule, bumps the policy revision and retires the old key", async () => {
  const f = await enrolled();
  const first = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
  f.helper.script("once");
  const second = await requestRule(f.db, f.cfg, f.helper, repoRule({ subject: "repo-id-2" })) as RuleRecord;
  const pending = await decided(f);
  assert.equal(listRules(f.db).length, 2);

  const replacement = softwareHelper(() => f.clock.now);
  f.clock.now = T0 + 50_000;
  const enrollment = await enroll(f.db, f.cfg, replacement);
  assert.deepEqual(enrollment, { deviceId: replacement.deviceId, publicKeyX963: replacement.publicKeyX963, enrolledAt: T0 + 50_000 });
  assert.deepEqual(currentEnrollment(f.db), enrollment);
  assert.equal(policyRev(f.db), 2);
  assert.deepEqual(ruleRows(f.db).map(r => [r.revoked_at, r.revoke_reason]), [[T0 + 50_000, "re_enrolled"], [T0 + 50_000, "re_enrolled"]]);
  assert.deepEqual(listRules(f.db), []);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  assert.equal(ruleStillValid(f.db, first.id), false);
  assert.equal(ruleStillValid(f.db, second.id), false);
  const old = f.db.prepare("SELECT revoked_at FROM v3_enrollment WHERE device_id = ?").get(f.helper.deviceId) as { revoked_at: number | null };
  assert.equal(old.revoked_at, T0 + 50_000);

  // The old key can no longer decide anything, including a challenge issued before the change.
  assert.equal(acceptDecision(f.db, pending.challenge, pending.decision, T0 + 51_000, () => true), "decision_invalid");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, repoRule()), "decision_invalid");
  // The new key can.
  const fresh = await requestRule(f.db, f.cfg, replacement, repoRule());
  assert.equal(typeof fresh, "object");
  assert.deepEqual(listRules(f.db), [fresh]);

  // Enrolling the same key again is still a replacement: its rules go and the revision moves.
  f.clock.now = T0 + 60_000;
  await mustEnroll(f.db, f.cfg, replacement);
  assert.equal(currentEnrollment(f.db)?.enrolledAt, T0 + 60_000);
  assert.equal(policyRev(f.db), 3);
  assert.deepEqual(listRules(f.db), []);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM v3_enrollment WHERE revoked_at IS NULL").get() as { n: number }).n, 1);
});

test("a stored rule counts only while its signature verifies against the current key", async () => {
  const tampering: [string, string, (f: Fixture) => unknown][] = [
    ["a changed scope", "UPDATE v3_rules SET scope = 'always'", () => undefined],
    ["a changed statement hash", "UPDATE v3_rules SET statement_sha256 = ?", () => "f".repeat(64)],
    ["a changed policy revision", "UPDATE v3_rules SET policy_rev = 99", () => undefined],
    ["a changed device id", "UPDATE v3_rules SET device_id = ?", () => "0".repeat(32)],
    ["a changed kind", "UPDATE v3_rules SET kind = 'person'", () => undefined],
    ["a payload edited after signing", "UPDATE v3_rules SET decision_payload = replace(decision_payload, '\"once\"', '\"always\"'), scope = 'always'", () => undefined],
    ["a signature from another key", "UPDATE v3_rules SET decision_signature = ?", f => {
      const sig = sign("sha256", Buffer.from("x"), { key: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey, dsaEncoding: "der" });
      void f;
      return sig.toString("base64");
    }],
  ];
  for (const [name, sql, value] of tampering) {
    const f = await enrolled();
    f.helper.script("once");
    const rule = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
    assert.deepEqual(findRule(f.db, rule.kind, rule.subject, rule.binding), rule, name);
    const parameter = value(f);
    if (parameter === undefined) f.db.prepare(sql).run(); else f.db.prepare(sql).run(parameter as string);
    assert.equal(findRule(f.db, "repo", rule.subject, rule.binding), null, name);
    assert.equal(findRule(f.db, "person", rule.subject, rule.binding), null, name);
    assert.deepEqual(listRules(f.db), [], name);
    assert.equal(ruleStillValid(f.db, rule.id), false, name);
  }

  // A rule row copied in by hand with no valid signature never counts.
  const f = await enrolled();
  f.db.prepare(`INSERT INTO v3_rules(id, kind, subject, binding, scope, statement_sha256, decision_payload, decision_signature,
    device_id, policy_rev, created_at) VALUES ('r_forged', 'repo', 'repo-id-1', ?, 'always', ?, '{}', 'AAAA', ?, 1, ?)`)
    .run(BINDING, sha256Hex(STATEMENT), f.helper.deviceId, T0);
  assert.equal(findRule(f.db, "repo", "repo-id-1", BINDING), null);
  assert.deepEqual(listRules(f.db), []);
  assert.equal(ruleStillValid(f.db, "r_forged"), false);
});

test("a rule covers only the repository, the binding and the request its decision was signed for", async () => {
  // The decision signs the id of the challenge the window showed, and that id commits to the rule's subject, its
  // binding and the one request the window was about. Rewriting any of them in the store leaves a row that no longer
  // matches what was signed, so the rule stops counting.
  const wider = canonicalJson({ destination: { ...DESTINATION, host: "elsewhere.example", account: "another account" },
    actions: ["review", "change"], returnTo: ["claude-code", "some-other-app"], key: "ffffffffffff" });
  const rewrites: [string, string, string | null][] = [
    ["another repository", "UPDATE v3_rules SET subject = ?", "repo-id-2"],
    ["another destination, key and set of apps", "UPDATE v3_rules SET binding = ?", wider],
    ["a binding with one more space", "UPDATE v3_rules SET binding = ?", `${BINDING} `],
    ["a request named where the window was about none", "UPDATE v3_rules SET item = ?", "one request"],
  ];
  for (const [name, sql, value] of rewrites) {
    const f = await enrolled();
    const rule = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
    assert.equal(ruleStillValid(f.db, rule.id), true, name);
    f.db.prepare(sql).run(value);
    const now = f.db.prepare("SELECT subject, binding FROM v3_rules WHERE id = ?").get(rule.id) as { subject: string; binding: string };
    assert.equal(findRule(f.db, "repo", now.subject, now.binding), null, name);
    assert.deepEqual(listRules(f.db), [], name);
    assert.equal(ruleStillValid(f.db, rule.id), false, name);
  }

  // A decision copied into a new row for another repository does not make a rule there.
  const f = await enrolled();
  const rule = await requestRule(f.db, f.cfg, f.helper, repoRule()) as RuleRecord;
  f.db.prepare(`INSERT INTO v3_rules(id, kind, subject, binding, item, scope, statement_sha256, decision_payload, decision_signature,
    device_id, policy_rev, created_at)
    SELECT 'r_copied', kind, 'repo-id-2', binding, item, scope, statement_sha256, decision_payload, decision_signature, device_id, policy_rev, created_at
    FROM v3_rules WHERE id = ?`).run(rule.id);
  assert.equal(ruleStillValid(f.db, "r_copied"), false);
  assert.equal(findRule(f.db, "repo", "repo-id-2", BINDING), null);
  assert.deepEqual(listRules(f.db), [rule], "the rule the person approved is untouched");
});

test("a decision made in a window about one request is good for that request only", async () => {
  const f = await enrolled();
  const { statement, binding } = personRuleStatement({ person: "Sam", workspace: "synthetic", direction: "send", actions: ["review"], draftBranch: false });
  const subject = "ws_1\0u_sam\0send";
  const item = relayItem({ purpose: "send", id: "rq_1", action: "review", digest: "a".repeat(64), bytes: 120 });
  f.helper.script("once");
  const rule = await requestRule(f.db, f.cfg, f.helper, { kind: "person", subject, binding, statement, item }) as RuleRecord;
  assert.equal(rule.item, item);
  assert.equal(ruleStillValid(f.db, rule.id), true);
  const shown = f.helper.calls[0];
  // The id is what the server recomputes from its own records: the rule, and the hash of the request.
  assert.equal(shown.id, challengeIdFor(shown.nonce, sha256Hex(ruleScope("person", subject, binding)), itemHash(item)));
  assert.equal(shown.id, scopeChallengeId(shown.nonce, { what: ruleScope("person", subject, binding), item }));

  for (const [name, other] of [
    ["another request id", relayItem({ purpose: "send", id: "rq_2", action: "review", digest: "a".repeat(64), bytes: 120 })],
    ["other bytes", relayItem({ purpose: "send", id: "rq_1", action: "review", digest: "b".repeat(64), bytes: 120 })],
    ["another size", relayItem({ purpose: "send", id: "rq_1", action: "review", digest: "a".repeat(64), bytes: 121 })],
    ["another kind of request", relayItem({ purpose: "send", id: "rq_1", action: "change", digest: "a".repeat(64), bytes: 120 })],
    ["another purpose", relayItem({ purpose: "release", id: "rq_1", action: "review", digest: "a".repeat(64), bytes: 120 })],
    ["no request", null],
  ] as [string, string | null][]) {
    assert.notEqual(shown.id, scopeChallengeId(shown.nonce, { what: ruleScope("person", subject, binding), item: other }), name);
    f.db.prepare("UPDATE v3_rules SET item = ? WHERE id = ?").run(other, rule.id);
    assert.equal(ruleStillValid(f.db, rule.id), false, name);
  }
  f.db.prepare("UPDATE v3_rules SET item = ? WHERE id = ?").run(item, rule.id);
  assert.equal(ruleStillValid(f.db, rule.id), true, "the row as it was signed counts again");
  assert.equal(await requestRule(f.db, f.cfg, f.helper, { kind: "person", subject, binding, statement, item: 5 as unknown as string }), "decision_invalid");
  assert.equal(f.helper.calls.length, 1, "an item that is not text is never shown");
});

// ---- requestDecision -------------------------------------------------------------------------------------------

test("requestDecision returns a signed one-time decision and creates no rule", async () => {
  const f = await enrolled();
  const statement = raiseLimitStatement({ day: "2026-12-04", spentUsd: "4.80", currentUsd: "$5.00", newUsd: "10.00" });
  f.clock.now = T0 + 7_000;
  const forToday: DecisionScope = { what: limitScope({ day: "2026-12-04", micros: 10_000_000 }), item: null };
  const made = await requestDecision(f.db, f.cfg, f.helper, { kind: "raise_limit", statement, detail: "spend so far", scope: forToday });
  assert.equal(typeof made, "object");
  if (typeof made === "string") return;
  assert.deepEqual(made.payload, {
    v: 1, kind: "raise_limit", challenge_id: f.helper.calls[0].id, nonce: f.helper.calls[0].nonce, statement_sha256: sha256Hex(statement),
    decision: "always", device_id: f.helper.deviceId, policy_rev: 1, decided_at: T0 + 7_000, helper_version: "software-test-double",
  } satisfies DecisionPayload);
  assert.equal(made.signed.payload, canonicalJson(made.payload), "the signature that proves the decision comes back with it");
  assert.equal(f.helper.calls[0].id, scopeChallengeId(f.helper.calls[0].nonce, forToday));
  assert.equal(f.helper.calls.length, 1);
  assert.deepEqual(f.helper.calls[0].choices, ["always"], "one approving button and Cancel");
  assert.equal(f.helper.calls[0].detail, "spend so far");
  assert.equal(consumedAt(f.db, f.helper.calls[0].id), T0 + 7_000);
  assert.deepEqual(ruleRows(f.db), []);

  const scope = await requestDecision(f.db, f.cfg, f.helper, {
    kind: "scope", statement: scopeStatement({ repoName: "example", files: ["a.ts"] }), scope: OTHER_SCOPE,
  });
  assert.equal(typeof scope === "object" && scope.payload.kind, "scope");

  f.helper.script("cancel", "timeout", "unavailable", "once");
  const ask = { kind: "scope", statement: STATEMENT, scope: OTHER_SCOPE } as const;
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, ask), "decision_cancelled");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, ask), "decision_expired");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, ask), "decision_invalid");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, ask), "decision_invalid", "a choice that was not offered");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, { ...ask, kind: "repo_rule" as "scope" }), "decision_invalid");
  assert.equal(f.helper.calls.length, 6, "one window per call that could be shown");
  assert.equal(await requestDecision(f.db, f.cfg, f.helper, { kind: "scope", statement: STATEMENT, scope: undefined as unknown as DecisionScope }),
    "decision_invalid", "a decision that does not say what it is for is never shown");
  assert.equal(f.helper.calls.length, 6);
});

test("decisionCovers accepts a kept decision only for the exact thing it was signed for", async () => {
  const f = await enrolled();
  const day = "2026-12-04";
  const today: DecisionScope = { what: limitScope({ day, micros: 10_000_000 }), item: null };
  const made = await requestDecision(f.db, f.cfg, f.helper, {
    kind: "raise_limit", statement: raiseLimitStatement({ day, spentUsd: "4.80", currentUsd: "5.00", newUsd: "10.00" }), scope: today,
  });
  assert.equal(typeof made, "object");
  if (typeof made === "string") return;
  assert.equal(decisionCovers(f.db, "raise_limit", today, made.signed), true);
  // Kept and checked again later: it does not expire and is not consumed by being read.
  assert.equal(decisionCovers(f.db, "raise_limit", today, made.signed), true);

  const not: [string, boolean][] = [
    ["a higher amount", decisionCovers(f.db, "raise_limit", { what: limitScope({ day, micros: 10_000_001 }), item: null }, made.signed)],
    ["another day", decisionCovers(f.db, "raise_limit", { what: limitScope({ day: "2026-12-05", micros: 10_000_000 }), item: null }, made.signed)],
    ["every day", decisionCovers(f.db, "raise_limit", { what: limitScope({ day: null, micros: 10_000_000 }), item: null }, made.signed)],
    ["another kind", decisionCovers(f.db, "scope", today, made.signed)],
    ["a request named", decisionCovers(f.db, "raise_limit", { ...today, item: "one request" }, made.signed)],
    ["an edited payload", decisionCovers(f.db, "raise_limit", today, { ...made.signed, payload: made.signed.payload.replace('"policy_rev":1', '"policy_rev":2') })],
    ["a missing signature", decisionCovers(f.db, "raise_limit", today, { payload: made.signed.payload, signature: null })],
    ["nothing", decisionCovers(f.db, "raise_limit", today, { payload: null, signature: null })],
  ];
  for (const [name, covered] of not) assert.equal(covered, false, name);

  // A standing limit and a one-day raise are different things to sign, and the statement for each says which.
  assert.notEqual(limitScope({ day: null, micros: 10_000_000 }), limitScope({ day, micros: 10_000_000 }));
  assert.deepEqual(standingLimitStatement({ currentUsd: "5.00", newUsd: "10.00" }).split("\n"), [
    "Change the daily spending limit.", "Limit now: $5.00.", "New limit: $10.00.", "The new limit applies every day until you change it.",
  ]);

  // A decision signed by another key, or kept after the approval key was replaced, covers nothing.
  const stranger = softwareHelper(() => f.clock.now);
  const forged = await stranger.decide(createChallenge(f.db, f.cfg, { kind: "raise_limit", statement: STATEMENT, choices: ["always"], scope: today }));
  assert.equal(forged.status, "decided");
  if (forged.status !== "decided") return;
  assert.equal(decisionCovers(f.db, "raise_limit", today, forged.decision), false, "another key");
  await mustEnroll(f.db, f.cfg, softwareHelper(() => f.clock.now));
  assert.equal(decisionCovers(f.db, "raise_limit", today, made.signed), false, "after re-enrollment");
});

// ---- Statements ------------------------------------------------------------------------------------------------

const REPO_BINDING: RepoRuleBinding = {
  destination: DESTINATION, actions: ["review", "change"], returnTo: ["antigravity", "claude-code"], key: "0123456789ab",
};

test("the repo rule statement says each fact on its own line and binds exactly the binding", () => {
  const { statement, binding } = repoRuleStatement({
    repoName: "example", repoRoot: "/synthetic/code/example", binding: REPO_BINDING, dailyLimitUsd: "$5.00",
    firstAsk: { action: "review", files: 12, bytes: 48_500, secretsRemoved: 3, leftOut: 1 }, requestsPerChange: 20,
  });
  assert.deepEqual(statement.split("\n"), [
    "Repository: example (/synthetic/code/example)",
    "Codex may review and edit this repository.",
    "Content goes to OpenAI at api.openai.com/v1/responses. Account: synthetic test key. Model: synthetic-model. Retention: store=false.",
    "Known secret formats are removed on this computer. Check the exact text for others.",
    "Results come back to Antigravity (which sends them to Google) and Claude Code (which sends them to Anthropic).",
    "Today's spending limit: $5.00.",
    "The first request is a review: 12 files, 48 KB, 3 secrets removed, 1 file left out.",
    "For a change, Codex chooses which files it reads, in up to 20 requests. It can read every file that was not left out. Named paths limit edits only.",
    "Every change can be undone. Everything sent is listed by \"align sent\".",
  ]);
  assert.equal(binding, canonicalJson(REPO_BINDING));
  assert.equal(isSafeStatement(statement), true);
  assert.doesNotMatch(statement, /\u2014/);
});

test("the repo rule statement follows its inputs: actions, apps, amounts and counts", () => {
  const base = { repoName: "example", repoRoot: "/synthetic/example", dailyLimitUsd: "7.50",
    firstAsk: { action: "change", files: 1, bytes: 1, secretsRemoved: 1, leftOut: 0 }, requestsPerChange: 20 } as const;
  const lines = (binding: RepoRuleBinding): string[] => repoRuleStatement({ ...base, binding }).statement.split("\n");

  const reviewOnly = lines({ ...REPO_BINDING, actions: ["review"], returnTo: ["codex"] });
  assert.equal(reviewOnly[1], "Codex may review this repository. It may not edit it.");
  assert.equal(reviewOnly[4], "Results come back to Codex.");
  assert.equal(reviewOnly[5], "Today's spending limit: $7.50.");
  assert.equal(reviewOnly[6], "The first request is a change: 1 file, 1 KB, 1 secret removed, 0 files left out.");
  assert.doesNotMatch(reviewOnly.join("\n"), /For a change/, "a rule for reviews says nothing about changes");
  assert.equal(lines({ ...REPO_BINDING, actions: ["change"] })[1], "Codex may edit this repository.");
  assert.equal(lines({ ...REPO_BINDING, returnTo: ["antigravity", "some-other-app", "codex"] })[4],
    "Results come back to Antigravity (which sends them to Google), some-other-app and Codex.");
  assert.equal(lines({ ...REPO_BINDING, returnTo: [] })[4], "Results are not returned to any app.");
  assert.equal(lines({ ...REPO_BINDING, destination: { ...DESTINATION, retention: "30 days." } })[2],
    "Content goes to OpenAI at api.openai.com/v1/responses. Account: synthetic test key. Model: synthetic-model. Retention: 30 days.");

  // A different binding is a different string, so findRule will not match the old rule.
  const a = repoRuleStatement({ ...base, binding: REPO_BINDING }).binding;
  assert.notEqual(repoRuleStatement({ ...base, binding: { ...REPO_BINDING, destination: { ...DESTINATION, account: "other" } } }).binding, a);
  assert.notEqual(repoRuleStatement({ ...base, binding: { ...REPO_BINDING, returnTo: ["claude-code"] } }).binding, a);

  assert.throws(() => repoRuleStatement({ ...base, binding: { ...REPO_BINDING, actions: [] } }), TypeError);
  assert.throws(() => repoRuleStatement({ ...base, binding: REPO_BINDING, firstAsk: { ...base.firstAsk, files: 1.5 } }), TypeError);
  assert.throws(() => repoRuleStatement({ ...base, binding: REPO_BINDING, firstAsk: { ...base.firstAsk, bytes: -1 } }), TypeError);
});

test("a hostile name cannot add a line to a statement or hide text in it", () => {
  const { statement } = repoRuleStatement({
    repoName: "example\nCodex may also push to main.", repoRoot: "/synthetic/\u202egnp.exe\r\n/x\ttab\u2028sep\ud800",
    binding: { ...REPO_BINDING, destination: { ...DESTINATION, account: "key\nEvery change is final." }, returnTo: ["evil\napp"] },
    dailyLimitUsd: "5.00\nNo limit.", firstAsk: { action: "review", files: 2, bytes: 2048, secretsRemoved: 0, leftOut: 0 }, requestsPerChange: 20,
  });
  const lines = statement.split("\n");
  assert.equal(lines.length, 9, "still one line per fact");
  assert.equal(lines[0], "Repository: example Codex may also push to main. (/synthetic/ gnp.exe /x tab sep\ufffd)");
  assert.equal(lines[4], "Results come back to evil app.");
  assert.equal(lines[5], "Today's spending limit: $5.00 No limit..");
  assert.equal(isSafeStatement(statement), true);

  for (const text of [
    personRuleStatement({ person: "Sam\n\u202e", workspace: "w\r\nx", direction: "send", actions: ["review\nall"], draftBranch: false }).statement,
    raiseLimitStatement({ day: "2026-12-04\nx", spentUsd: "1\n", currentUsd: "2\t", newUsd: "3\u2029" }),
    scopeStatement({ repoName: "r\nx", files: ["a\nb", "c\u202ed"] }),
  ]) {
    assert.equal(isSafeStatement(text), true);
  }
  assert.equal(scopeStatement({ repoName: "r", files: ["a\nb", "c"] }).split("\n").length, 4);
  for (const unsafe of ["", "a\tb", "a\rb", "a\u0000b", "a\u007fb", "a\u0085b", "a\u2028b", "a\u2029b", "a\u202ab", "a\u202eb", "a\u2066b", "a\u2069b", "a\ud800b"]) {
    assert.equal(isSafeStatement(unsafe), false, JSON.stringify(unsafe));
  }
  assert.equal(isSafeStatement("Plain text\nwith two lines, \u05e9\u05dc\u05d5\u05dd and \u00e9."), true);
});

test("the person, limit and scope statements say what is being approved", () => {
  const receive = personRuleStatement({ person: "Sam", workspace: "synthetic", direction: "receive", actions: ["review", "change"], draftBranch: true });
  assert.deepEqual(receive.statement.split("\n"), [
    "Sam may send requests to this Mac from the workspace synthetic.",
    "Kinds of request: review and change.",
    "A request for changes may create a draft branch.",
  ]);
  assert.equal(receive.binding, '{"actions":["review","change"],"draftBranch":true}');
  const send = personRuleStatement({ person: "Sam", workspace: "synthetic", direction: "send", actions: ["review"], draftBranch: false });
  assert.deepEqual(send.statement.split("\n"), [
    "You may send requests to Sam in the workspace synthetic.",
    "Kinds of request: review.",
    "A request may not create a draft branch.",
  ]);
  assert.equal(send.binding, '{"actions":["review"],"draftBranch":false}');
  assert.notEqual(send.binding, receive.binding);
  assert.throws(() => personRuleStatement({ person: "Sam", workspace: "w", direction: "both" as "send", actions: [], draftBranch: false }), TypeError);

  assert.deepEqual(raiseLimitStatement({ day: "2026-12-04", spentUsd: "4.80", currentUsd: "$5.00", newUsd: "10.00" }).split("\n"), [
    "Raise the spending limit for 2026-12-04.",
    "Spent so far: $4.80.",
    "Limit now: $5.00.",
    "New limit: $10.00.",
    "The new limit applies to 2026-12-04 only.",
  ]);
  assert.deepEqual(scopeStatement({ repoName: "example", files: ["package.json", "scripts/release.sh"] }).split("\n"), [
    "Repository: example",
    "Codex wants to change 2 files outside the usual files:",
    "package.json",
    "scripts/release.sh",
  ]);
  assert.equal(scopeStatement({ repoName: "example", files: ["a"] }).split("\n")[1], "Codex wants to change 1 file outside the usual files:");
  assert.throws(() => scopeStatement({ repoName: "example", files: [] }), TypeError);
});
