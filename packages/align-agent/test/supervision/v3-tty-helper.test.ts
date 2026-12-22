import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";
import { DEFAULT_LIMITS } from "../../src/supervision/v3/config.ts";
import {
  assuranceLabel, createApprovalHelper, decisionAssurance, detectDefaultApprovalMode, deviceIdFor,
  isAssuranceCompatible, keyAlgFor, verifyDecision,
} from "../../src/supervision/v3/helper.ts";
import { passkeyHelper, verifyWebAuthnAssertion } from "../../src/supervision/v3/passkey-helper.ts";
import type { PasskeyCeremonyPort, WebAuthnAssertion } from "../../src/supervision/v3/passkey-helper.ts";
import {
  currentEnrollment, enroll, enrollmentAssurance, findRule, listRules, requestRule, ruleAssurance, ruleStillValid,
} from "../../src/supervision/v3/rules.ts";
import { enrollScope, enrollStatement, isSafeStatement, ruleScope, scopeChallengeId } from "../../src/supervision/v3/statement.ts";
import { openV3Store } from "../../src/supervision/v3/store.ts";
import {
  ed25519DeviceId, encodeEd25519PublicKey, encryptSoftwareKey, generateChallengeCode, headlessHandoffMessage,
  readSoftwareKeyFile, signSoftwareDecision, ttySoftwareHelper, unlockSoftwareKey, writeSoftwareKeyFile,
} from "../../src/supervision/v3/tty-helper.ts";
import type { TtySession } from "../../src/supervision/v3/tty-helper.ts";
import type { Challenge, Destination, V3Config } from "../../src/supervision/v3/types.ts";

const T0 = Date.parse("2026-12-06T12:00:00.000Z");
const DESTINATION: Destination = Object.freeze({
  provider: "anthropic",
  host: "api.anthropic.com",
  path: "/v1/messages",
  account: "synthetic test key",
  model: "claude-sonnet-4-6",
  retention: "commercial API",
});
const BINDING = canonicalJson({ destination: DESTINATION, actions: ["review", "change"], returnTo: ["claude-code"], key: "0123456789ab" });
const STATEMENT = "Repository: example (/synthetic/example)\nAlign may review and edit this repository.";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeTempHome(): { home: string; keyPath: string } {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-tty-test-")), "v3");
  return { home, keyPath: path.join(home, "confirm", "software.key") };
}

function makeConfig(home: string, clock: { now: number }): V3Config {
  return Object.freeze({
    home,
    destination: DESTINATION,
    limits: DEFAULT_LIMITS,
    prices: Object.freeze({ inputPicoPerToken: 1, outputPicoPerToken: 1, assumed: false }),
    now: () => clock.now,
  });
}

function makeChallenge(over: Partial<Challenge> = {}): Challenge {
  const statement = over.statement ?? STATEMENT;
  return Object.freeze({
    v: 1,
    id: scopeChallengeId("f0e0d0c0b0a090807060504030201000", { what: ruleScope("repo", "repo-1", BINDING), item: null }),
    nonce: "f0e0d0c0b0a090807060504030201000",
    kind: "repo_rule",
    issuedAt: T0,
    expiresAt: T0 + 120_000,
    policyRev: 1,
    statement,
    statementSha256: sha256Hex(statement),
    choices: ["always", "once"],
    ...over,
  });
}

function makeEnrollChallenge(over: Partial<Challenge> = {}): Challenge {
  const statement = enrollStatement();
  return makeChallenge({
    kind: "enroll",
    id: scopeChallengeId("00112233445566778899aabbccddeeff", { what: enrollScope(), item: null }),
    nonce: "00112233445566778899aabbccddeeff",
    statement,
    statementSha256: sha256Hex(statement),
    choices: ["always"],
    ...over,
  });
}

/** Injectable deterministic TTY session double (never touches /dev/tty or process.stdin). */
function fakeTty(lines: (string | null)[], isTTY = true): {
  session: TtySession;
  written: string[];
  closed: () => boolean;
} {
  const queue = [...lines];
  const written: string[] = [];
  let isClosed = false;
  const session: TtySession = {
    isTTY,
    write(text: string): void {
      written.push(text);
    },
    async readLine(options?: { readonly hidden?: boolean; readonly signal?: AbortSignal }): Promise<string | null> {
      if (options?.signal?.aborted) return null;
      return queue.length > 0 ? queue.shift()! : null;
    },
    close(): void {
      isClosed = true;
    },
  };
  return { session, written, closed: () => isClosed };
}

/** Clean non-agent environment so tests work even when executed inside an agent shell. */
const CLEAN_ENV: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

// ---- 1. Encrypted key custody (scrypt N=32768 + AES-256-GCM, 0600, O_NOFOLLOW) ---------------------------------

test("software key custody encrypts with scrypt N=32768 + AES-256-GCM, enforces 0600 and O_NOFOLLOW, and rejects tampering", () => {
  const { keyPath } = makeTempHome();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encodedPub = encodeEd25519PublicKey(publicKey);
  assert.equal(encodedPub.length, 52);
  assert.ok(encodedPub.startsWith("ed25519:"));

  const devId = ed25519DeviceId(encodedPub);
  assert.match(devId, /^[a-f0-9]{32}$/);
  assert.equal(deviceIdFor(encodedPub), devId);
  assert.equal(keyAlgFor(encodedPub), "ed25519");

  const envelope = encryptSoftwareKey(privateKey, encodedPub, devId, "correct-horse-battery-staple");
  assert.equal(envelope.kdf, "scrypt");
  assert.equal(envelope.scrypt.N, 32768);
  assert.equal(envelope.cipher, "aes-256-gcm");

  writeSoftwareKeyFile(keyPath, envelope);
  assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);

  const loaded = readSoftwareKeyFile(keyPath);
  assert.ok(loaded);
  assert.equal(loaded.device_id, devId);

  // Correct passphrase unlocks; wrong or empty passphrase fails closed.
  const unlocked = unlockSoftwareKey(loaded, "correct-horse-battery-staple");
  assert.ok(unlocked);
  assert.equal(unlocked.publicKey, encodedPub);
  assert.equal(unlocked.deviceId, devId);
  assert.equal(unlockSoftwareKey(loaded, "wrong-passphrase"), null);
  assert.equal(unlockSoftwareKey(loaded, ""), null);
  assert.equal(unlockSoftwareKey(loaded, null), null);

  // Tampering with ciphertext or AAD-bound metadata fails GCM auth tag verification.
  const ctBuf = Buffer.from(envelope.ciphertext, "base64");
  ctBuf[0] ^= 0x01;
  assert.equal(unlockSoftwareKey({ ...envelope, ciphertext: ctBuf.toString("base64") }, "correct-horse-battery-staple"), null);

  const otherKey = encodeEd25519PublicKey(generateKeyPairSync("ed25519").publicKey);
  assert.equal(
    unlockSoftwareKey({ ...envelope, public_key: otherKey, device_id: ed25519DeviceId(otherKey) }, "correct-horse-battery-staple"),
    null,
  );

  // Loose permissions (group/world readable) are refused fail-closed.
  fs.chmodSync(keyPath, 0o644);
  assert.equal(readSoftwareKeyFile(keyPath), null, "refuses mode 0644");
  fs.chmodSync(keyPath, 0o640);
  assert.equal(readSoftwareKeyFile(keyPath), null, "refuses mode 0640");
  fs.chmodSync(keyPath, 0o600);
  assert.ok(readSoftwareKeyFile(keyPath));

  // Symlink target is refused via O_NOFOLLOW on both read and write.
  const linkPath = path.join(path.dirname(keyPath), "symlink.key");
  fs.symlinkSync(keyPath, linkPath);
  assert.equal(readSoftwareKeyFile(linkPath), null, "O_NOFOLLOW refuses symlink read");
  assert.throws(() => writeSoftwareKeyFile(linkPath, envelope), /symlink/);
});

// ---- 2. Interactive TTY 6-char challenge code, detail viewer, and Ed25519 signing ------------------------------

test("ttySoftwareHelper prompts on TTY with 6-char code, views sanitized detail, encrypts key, and signs v2 Ed25519 decisions", async () => {
  const { keyPath } = makeTempHome();
  const clock = { now: T0 };
  const codes = ["K7M-4QP", "R9N-2TV"];
  const enrollTty = fakeTty(["always k7m4qp", "my-tty-passphrase"]);
  const decideTty = fakeTty(["v", "once WRONG-1", "once R9N-2TV", "wrong-pass", "my-tty-passphrase"]);
  const sessions = [enrollTty.session, decideTty.session];

  const helper = ttySoftwareHelper({
    keyPath,
    now: () => clock.now,
    env: CLEAN_ENV,
    openTty: () => sessions.shift() ?? null,
    generateCode: () => codes.shift() ?? "BCD-FGH",
  });

  // Enroll creates encrypted key and returns verified v2 software-key decision.
  const enrollChallenge = makeEnrollChallenge();
  const enrolled = await helper.enroll(enrollChallenge);
  assert.equal(enrolled.status, "enrolled");
  if (enrolled.status !== "enrolled") return;
  assert.equal(enrollTty.closed(), true);
  assert.ok(enrollTty.written.join("").includes("[ALIGN APPROVAL - SOFTWARE KEY (NOT TOUCH ID)]"));
  assert.ok(enrollTty.written.join("").includes("K7M-4QP"));
  assert.equal(enrolled.publicKeyX963.length, 52);
  assert.ok(enrolled.publicKeyX963.startsWith("ed25519:"));
  assert.equal(enrolled.deviceId, deviceIdFor(enrolled.publicKeyX963));

  const enrollPayload = verifyDecision(enrolled.publicKeyX963, enrolled.decision, {
    expectedKeyAlg: "ed25519",
    expectedAssurance: "software-key",
  });
  assert.ok(enrollPayload);
  assert.equal(enrollPayload.v, 2);
  assert.equal(decisionAssurance(enrollPayload), "software-key");
  assert.equal(Buffer.from(enrolled.decision.signature, "base64").length, 64);

  // Decide shows sanitized detail on 'v', rejects wrong code, accepts matching code + retries passphrase.
  clock.now = T0 + 5_000;
  const challenge = makeChallenge({ detail: "line1\r\nline2 \u202ebidi\u0007end" });
  const outcome = await helper.decide(challenge);
  assert.equal(outcome.status, "decided");
  if (outcome.status !== "decided") return;
  assert.equal(decideTty.closed(), true);
  const transcript = decideTty.written.join("");
  assert.ok(transcript.includes("line1\nline2 bidiend"), "detail sanitized before TTY output");
  assert.ok(transcript.includes("Invalid choice or code."));
  assert.ok(transcript.includes("Incorrect passphrase."));

  const decidedPayload = verifyDecision(enrolled.publicKeyX963, outcome.decision, {
    expectedKeyAlg: "ed25519",
    expectedAssurance: "software-key",
  });
  assert.ok(decidedPayload);
  assert.equal(decidedPayload.v, 2);
  assert.equal(decidedPayload.decision, "once");
  assert.equal(decidedPayload.assurance, "software-key");
});

test("ttySoftwareHelper enforces challenge code mismatch limit, cancel, timeout, and random 6-char code format", async () => {
  const code = generateChallengeCode();
  assert.match(code, /^[BCDFGHJKLMNPQRSTVWXZ23456789]{3}-[BCDFGHJKLMNPQRSTVWXZ23456789]{3}$/);

  const { keyPath } = makeTempHome();
  const clock = { now: T0 };

  // 3 wrong codes cancel enrollment without creating key file.
  const badAttempts = fakeTty(["always 000-000", "always 111-111", "always 222-222"]);
  const helperBad = ttySoftwareHelper({
    keyPath,
    now: () => clock.now,
    env: CLEAN_ENV,
    openTty: () => badAttempts.session,
    generateCode: () => "K7M-4QP",
    allowUnencrypted: true,
  });
  assert.equal((await helperBad.enroll(makeEnrollChallenge())).status, "cancelled");
  assert.equal(fs.existsSync(keyPath), false, "no key written after failed code attempts");

  // Explicit cancel cancels cleanly.
  const cancelTty = fakeTty(["cancel"]);
  const helperCancel = ttySoftwareHelper({
    keyPath,
    now: () => clock.now,
    env: CLEAN_ENV,
    openTty: () => cancelTty.session,
    generateCode: () => "K7M-4QP",
    allowUnencrypted: true,
  });
  assert.equal((await helperCancel.enroll(makeEnrollChallenge())).status, "cancelled");

  // Already-expired challenge times out immediately without opening TTY.
  let opened = false;
  const helperExpired = ttySoftwareHelper({
    keyPath,
    now: () => T0 + 200_000,
    env: CLEAN_ENV,
    openTty: () => { opened = true; return fakeTty([]).session; },
  });
  assert.equal((await helperExpired.enroll(makeEnrollChallenge())).status, "timeout");
  assert.equal(opened, false);
});

// ---- 3. agentMayRead guard & headless daemon handoff -----------------------------------------------------------

test("ttySoftwareHelper refuses agent-controlled shells and non-TTY streams via agentMayRead", async () => {
  const { keyPath } = makeTempHome();
  const agentEnvs: NodeJS.ProcessEnv[] = [
    { ...CLEAN_ENV, CLAUDECODE: "1" },
    { ...CLEAN_ENV, CODEX_SANDBOX: "seatbelt" },
    { ...CLEAN_ENV, CODEX_SANDBOX_NETWORK_DISABLED: "1" },
    { ...CLEAN_ENV, CODEX_THREAD_ID: "thread_123" },
  ];

  for (const env of agentEnvs) {
    let opened = false;
    const helper = ttySoftwareHelper({
      keyPath,
      now: () => T0,
      env,
      openTty: () => { opened = true; return fakeTty(["always K7M-4QP"]).session; },
      generateCode: () => "K7M-4QP",
      allowUnencrypted: true,
    });
    assert.equal((await helper.enroll(makeEnrollChallenge())).status, "unavailable");
    assert.equal(opened, false, "TTY never opened inside agent shell");
  }

  // Piped / non-TTY stream (isTTY: false) is also refused.
  const nonTty = fakeTty(["always K7M-4QP"], false);
  const helperNonTty = ttySoftwareHelper({
    keyPath,
    now: () => T0,
    env: CLEAN_ENV,
    openTty: () => nonTty.session,
    generateCode: () => "K7M-4QP",
    allowUnencrypted: true,
  });
  assert.equal((await helperNonTty.enroll(makeEnrollChallenge())).status, "unavailable");
  assert.equal(nonTty.closed(), true);
  assert.equal(nonTty.written.length, 0);

  // Headless daemon (openTty returns null) returns unavailable or delegates to onHeadless.
  assert.ok(headlessHandoffMessage("ch_123").includes("align approve"));
  assert.ok(headlessHandoffMessage("ch_123", "https://app.align.dev/app/approve-challenge?id=ch_123").includes("passkey"));

  const headlessNone = ttySoftwareHelper({ keyPath, now: () => T0, env: CLEAN_ENV, openTty: () => null });
  assert.equal((await headlessNone.enroll(makeEnrollChallenge())).status, "unavailable");

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encodedPub = encodeEd25519PublicKey(publicKey);
  const devId = ed25519DeviceId(encodedPub);
  const headlessDelegated = ttySoftwareHelper({
    keyPath,
    now: () => T0,
    env: CLEAN_ENV,
    openTty: () => null,
    onHeadless: async (challenge) => ({
      status: "enrolled",
      deviceId: devId,
      publicKeyX963: encodedPub,
      decision: signSoftwareDecision(privateKey, devId, challenge, "always", T0),
    }),
  });
  const delegated = await headlessDelegated.enroll(makeEnrollChallenge());
  assert.equal(delegated.status, "enrolled");
});

// ---- 4. Non-conflation & rules.ts persistence with createApprovalHelper ----------------------------------------

test("a software key is enrolled under a statement that is true of a software key", async () => {
  const { home, keyPath } = makeTempHome();
  const db = openV3Store(home);
  const tty = fakeTty(["always K7M-4QP", "pass-1"]);
  const helper = createApprovalHelper({
    mode: "software-key",
    tty: { keyPath, now: () => T0, env: CLEAN_ENV, openTty: () => tty.session, generateCode: () => "K7M-4QP" },
  });
  const enrolled = await enroll(db, makeConfig(home, { now: T0 }), helper);
  assert.equal(typeof enrolled, "object");
  const shown = tty.written.join("");
  assert.match(shown, /The key is a file on this computer, encrypted with a passphrase you choose next\. A program running as you can copy the file\./);
  assert.match(shown, /Align asks for the passphrase each time the key is used\./);
  assert.match(shown, /every rule approved with it ends\./);
  for (const claim of [/Secure Enclave/, /cannot be copied/, /this Mac/]) assert.doesNotMatch(shown, claim);
  db.close();

  for (const assurance of ["touch-id", "software-key", "passkey"] as const) assert.equal(isSafeStatement(enrollStatement(assurance)), true, assurance);
  assert.equal(enrollStatement("touch-id"), enrollStatement(), "a helper that names no kind of key gets the Mac's words");
  assert.doesNotMatch(enrollStatement("passkey"), /Secure Enclave|Touch ID/);
});

test("createApprovalHelper + rules.ts persist ed25519 software-key assurance and fail closed on tampering or touch-id forgery", async () => {
  const { home, keyPath } = makeTempHome();
  const db = openV3Store(home);
  const clock = { now: T0 };
  const cfg = makeConfig(home, clock);
  const sessions = [
    fakeTty(["always K7M-4QP", "pass-1"]).session,
    fakeTty(["always R9N-2TV", "pass-1"]).session,
  ];
  const codes = ["K7M-4QP", "R9N-2TV"];
  const helper = createApprovalHelper({
    mode: "software-key",
    tty: {
      keyPath,
      now: () => clock.now,
      env: CLEAN_ENV,
      openTty: () => sessions.shift() ?? null,
      generateCode: () => codes.shift() ?? "BCD-FGH",
    },
  });

  assert.equal(helper.assurance, "software-key");
  assert.equal(assuranceLabel("touch-id"), "Touch ID (Secure Enclave)");
  assert.equal(assuranceLabel("passkey"), "Passkey (WebAuthn UV)");
  assert.equal(assuranceLabel("software-key"), "Software key (TTY confirmation)");
  assert.equal(detectDefaultApprovalMode("linux", false), "software-key");
  assert.equal(detectDefaultApprovalMode("darwin", true), "touch-id");
  assert.equal(detectDefaultApprovalMode("darwin", false), "software-key");

  // Enroll and verify v3_enrollment records key_alg='ed25519', assurance='software-key'.
  const enrolled = await enroll(db, cfg, helper);
  assert.equal(typeof enrolled, "object");
  if (typeof enrolled === "string") return;
  assert.deepEqual(enrollmentAssurance(enrolled), { keyAlg: "ed25519", assurance: "software-key" });
  const dbEnroll = db.prepare("SELECT key_alg, assurance FROM v3_enrollment WHERE device_id = ?").get(enrolled.deviceId) as
    { key_alg: string; assurance: string };
  assert.deepEqual({ ...dbEnroll }, { key_alg: "ed25519", assurance: "software-key" });

  // Create a standing repo rule and verify v3_rules records assurance='software-key'.
  clock.now = T0 + 2_000;
  const rule = await requestRule(db, cfg, helper, { kind: "repo", subject: "repo-1", binding: BINDING, statement: STATEMENT });
  assert.equal(typeof rule, "object");
  if (typeof rule === "string") return;
  assert.equal(rule.assurance, "software-key");
  assert.equal(ruleAssurance(db, rule.id), "software-key");
  assert.equal(ruleStillValid(db, rule.id), true);
  assert.equal(findRule(db, "repo", "repo-1", BINDING)?.assurance, "software-key");
  assert.equal(listRules(db).length, 1);

  // Tampering v3_rules.assurance to 'touch-id' fails closed!
  db.prepare("UPDATE v3_rules SET assurance = 'touch-id' WHERE id = ?").run(rule.id);
  assert.equal(ruleStillValid(db, rule.id), false, "tampered rule assurance fails closed");
  assert.equal(findRule(db, "repo", "repo-1", BINDING), null);
  assert.equal(listRules(db).length, 0);
  db.prepare("UPDATE v3_rules SET assurance = 'software-key' WHERE id = ?").run(rule.id);
  assert.equal(ruleStillValid(db, rule.id), true);

  // Tampering v3_enrollment.assurance to 'touch-id' on an ed25519 key fails closed!
  db.prepare("UPDATE v3_enrollment SET assurance = 'touch-id' WHERE device_id = ?").run(enrolled.deviceId);
  assert.equal(currentEnrollment(db), null, "ed25519 enrollment claiming touch-id fails closed");
  db.prepare("UPDATE v3_enrollment SET assurance = 'software-key' WHERE device_id = ?").run(enrolled.deviceId);
  assert.ok(currentEnrollment(db));

  // Direct forgery check: an Ed25519 key signing a v2 payload claiming touch-id is rejected everywhere.
  assert.equal(isAssuranceCompatible("ed25519", "touch-id"), false);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const forgedPub = encodeEd25519PublicKey(publicKey);
  const forgedId = ed25519DeviceId(forgedPub);
  const forgedPayload = canonicalJson({
    v: 2, assurance: "touch-id", kind: "enroll", challenge_id: "ch_1", nonce: "n1",
    statement_sha256: "a".repeat(64), decision: "always", device_id: forgedId, policy_rev: 1,
    decided_at: T0, helper_version: "forged",
  });
  const forgedDecision = { payload: forgedPayload, signature: sign(null, Buffer.from(forgedPayload, "utf8"), privateKey).toString("base64") };
  assert.equal(verifyDecision(forgedPub, forgedDecision), null);

  db.close();
});

// ---- 5. WebAuthn UV passkey helper adapter ---------------------------------------------------------------------

function makeWebAuthnAssertion(input: {
  rpId: string;
  origin: string;
  challengeHash: Buffer;
  flags: number;
  signFn: (data: Buffer) => Buffer;
}): WebAuthnAssertion {
  const rpIdHash = createHash("sha256").update(input.rpId, "utf8").digest();
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(1, 0);
  const authData = Buffer.concat([rpIdHash, Buffer.from([input.flags]), counter]);
  const clientData = Buffer.from(JSON.stringify({
    type: "webauthn.get",
    challenge: input.challengeHash.toString("base64url"),
    origin: input.origin,
  }), "utf8");
  const signedData = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
  const signature = input.signFn(signedData);
  return {
    authenticatorData: authData.toString("base64url"),
    clientDataJSON: clientData.toString("base64url"),
    signature: signature.toString("base64url"),
  };
}

test("passkeyHelper verifies WebAuthn UP+UV assertions, rejects missing UV, omits detail, and persists assurance=passkey", async () => {
  const { home } = makeTempHome();
  const db = openV3Store(home);
  const clock = { now: T0 };
  const cfg = makeConfig(home, clock);

  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64");
  const devId = deviceIdFor(x963);
  const signP256 = (data: Buffer) => sign("sha256", data, { key: privateKey, dsaEncoding: "der" });

  let observedPromptKeys: string[] = [];
  let nextFlags = 0x05; // UP (0x01) + UV (0x04)

  const ceremony: PasskeyCeremonyPort = {
    async enroll({ prompt, buildPayload }) {
      observedPromptKeys = Object.keys(prompt);
      const { canonical, challengeHash } = buildPayload(devId, clock.now);
      return {
        status: "enrolled",
        publicKey: x963,
        deviceId: devId,
        decision: { payload: canonical, signature: signP256(Buffer.from(canonical, "utf8")).toString("base64") },
        assertion: makeWebAuthnAssertion({
          rpId: "app.align.dev",
          origin: "https://app.align.dev",
          challengeHash,
          flags: nextFlags,
          signFn: signP256,
        }),
      };
    },
    async decide({ prompt, buildPayload }) {
      observedPromptKeys = Object.keys(prompt);
      const { canonical, challengeHash } = buildPayload("always", clock.now);
      return {
        status: "decided",
        choice: "always",
        decision: { payload: canonical, signature: signP256(Buffer.from(canonical, "utf8")).toString("base64") },
        assertion: makeWebAuthnAssertion({
          rpId: "app.align.dev",
          origin: "https://app.align.dev",
          challengeHash,
          flags: nextFlags,
          signFn: signP256,
        }),
      };
    },
  };

  // Direct WebAuthn assertion verifier checks UP+UV (0x05), rpIdHash, origin, and challenge hash.
  const testHash = createHash("sha256").update("payload").digest();
  const validAssertion = makeWebAuthnAssertion({
    rpId: "app.align.dev", origin: "https://app.align.dev", challengeHash: testHash, flags: 0x05, signFn: signP256,
  });
  assert.equal(verifyWebAuthnAssertion({
    credentialPublicKey: x963, rpId: "app.align.dev", expectedOrigin: "https://app.align.dev",
    expectedChallengeHash: testHash, assertion: validAssertion,
  }), true);

  // Missing UV bit (UP=0x01 only) is rejected fail-closed!
  const noUvAssertion = makeWebAuthnAssertion({
    rpId: "app.align.dev", origin: "https://app.align.dev", challengeHash: testHash, flags: 0x01, signFn: signP256,
  });
  assert.equal(verifyWebAuthnAssertion({
    credentialPublicKey: x963, rpId: "app.align.dev", expectedOrigin: "https://app.align.dev",
    expectedChallengeHash: testHash, assertion: noUvAssertion,
  }), false, "assertion without UV flag is rejected");

  // Wrong rpId or wrong origin is rejected.
  assert.equal(verifyWebAuthnAssertion({
    credentialPublicKey: x963, rpId: "evil.example", expectedOrigin: "https://app.align.dev",
    expectedChallengeHash: testHash, assertion: validAssertion,
  }), false);
  assert.equal(verifyWebAuthnAssertion({
    credentialPublicKey: x963, rpId: "app.align.dev", expectedOrigin: "https://evil.example",
    expectedChallengeHash: testHash, assertion: validAssertion,
  }), false);

  // Passkey helper refuses enrollment when UV flag is missing.
  nextFlags = 0x01;
  const helperNoUv = passkeyHelper({ rpId: "app.align.dev", expectedOrigin: "https://app.align.dev", ceremony, now: () => clock.now });
  assert.equal((await helperNoUv.enroll(makeEnrollChallenge())).status, "unavailable");

  // With UP+UV (0x05), createApprovalHelper(passkey) enrolls and creates rules with assurance='passkey'.
  nextFlags = 0x05;
  const helper = createApprovalHelper({
    mode: "passkey",
    passkey: { rpId: "app.align.dev", expectedOrigin: "https://app.align.dev", ceremony, now: () => clock.now },
  });
  const enrolled = await enroll(db, cfg, helper);
  assert.equal(typeof enrolled, "object");
  if (typeof enrolled === "string") return;
  assert.deepEqual(enrollmentAssurance(enrolled), { keyAlg: "ecdsa-p256", assurance: "passkey" });

  clock.now = T0 + 3_000;
  const rule = await requestRule(db, cfg, helper, {
    kind: "repo", subject: "repo-1", binding: BINDING, statement: STATEMENT, detail: "SENSITIVE SOURCE CODE MUST NOT BE SENT",
  });
  assert.equal(typeof rule, "object");
  if (typeof rule === "string") return;
  assert.equal(observedPromptKeys.includes("detail"), false, "source code detail is never sent to browser passkey ceremony");
  assert.equal(rule.assurance, "passkey");
  assert.equal(ruleAssurance(db, rule.id), "passkey");
  assert.equal(ruleStillValid(db, rule.id), true);

  db.close();
});
