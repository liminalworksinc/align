import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";
import { deviceIdFor, swiftHelper, verifyDecision } from "../../src/supervision/v3/helper.ts";
import type { Challenge, DecisionPayload, SignedDecision } from "../../src/supervision/v3/types.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";

const PACKAGE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const T0 = Date.parse("2026-12-04T10:00:00.000Z");

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function challengeAt(issuedAt: number, over: Partial<Challenge> = {}): Challenge {
  const statement = over.statement ?? "Repository: example (/synthetic/example)\nCodex may review and edit this repository.";
  return {
    v: 1, id: "ch_000102030405060708090a0b0c0d0e0f", nonce: "f0e0d0c0b0a090807060504030201000", salt: "00", kind: "repo_rule",
    issuedAt, expiresAt: issuedAt + 120_000, policyRev: 7, statement, statementSha256: sha256Hex(statement),
    choices: ["always", "once"], ...over,
  };
}

/** A throwaway software key for signing hand-built payloads, so a refusal is about the payload and not the signature. */
function testKey(): { publicKeyX963: string; deviceId: string; signText: (text: string) => string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  return {
    publicKeyX963: x963.toString("base64"), deviceId: createHash("sha256").update(x963).digest("hex").slice(0, 32), privateKey,
    signText: text => sign("sha256", Buffer.from(text, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64"),
  };
}

function payloadFor(deviceId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1, kind: "repo_rule", challenge_id: "ch_000102030405060708090a0b0c0d0e0f", nonce: "f0e0d0c0b0a090807060504030201000",
    statement_sha256: "a".repeat(64), decision: "always", device_id: deviceId, policy_rev: 7, decided_at: T0, helper_version: "test",
    ...over,
  };
}

// ---- verifyDecision --------------------------------------------------------------------------------------------

test("verifyDecision accepts a decision from the software helper and returns its payload", async () => {
  const helper = softwareHelper(() => T0 + 1_000);
  const challenge = challengeAt(T0);
  const outcome = await helper.decide(challenge);
  assert.equal(outcome.status, "decided");
  if (outcome.status !== "decided") return;
  const payload = verifyDecision(helper.publicKeyX963, outcome.decision);
  assert.deepEqual(payload, {
    v: 1, kind: "repo_rule", challenge_id: challenge.id, nonce: challenge.nonce, statement_sha256: challenge.statementSha256,
    decision: "always", device_id: helper.deviceId, policy_rev: 7, decided_at: T0 + 1_000, helper_version: "software-test-double",
  } satisfies DecisionPayload);
  assert.equal(deviceIdFor(helper.publicKeyX963), helper.deviceId);
});

test("verifyDecision rejects a flipped signature bit, a changed payload and a different public key", async () => {
  const helper = softwareHelper(() => T0);
  const outcome = await helper.decide(challengeAt(T0));
  assert.equal(outcome.status, "decided");
  if (outcome.status !== "decided") return;
  const { payload, signature } = outcome.decision;
  assert.ok(verifyDecision(helper.publicKeyX963, { payload, signature }));

  const raw = Buffer.from(signature, "base64");
  for (const index of [4, 10, raw.length - 1]) {
    const flipped = Buffer.from(raw);
    flipped[index] ^= 0x01;
    assert.equal(verifyDecision(helper.publicKeyX963, { payload, signature: flipped.toString("base64") }), null, `bit in byte ${index}`);
  }
  assert.equal(verifyDecision(helper.publicKeyX963, { payload: payload.replace('"always"', '"once"'), signature }), null);
  assert.equal(verifyDecision(helper.publicKeyX963, { payload: payload.replace('"policy_rev":7', '"policy_rev":8'), signature }), null);
  assert.equal(verifyDecision(softwareHelper(() => T0).publicKeyX963, { payload, signature }), null, "another key");
  assert.equal(verifyDecision(testKey().publicKeyX963, { payload, signature }), null, "another key");
});

test("verifyDecision rejects a validly signed payload that is not exactly the decision fields", () => {
  const key = testKey();
  const signedObject = (value: unknown): SignedDecision => {
    const text = canonicalJson(value);
    return { payload: text, signature: key.signText(text) };
  };
  assert.ok(verifyDecision(key.publicKeyX963, signedObject(payloadFor(key.deviceId))), "the baseline is accepted");

  const refused: [string, unknown][] = [
    ["an extra field", payloadFor(key.deviceId, { extra: 1 })],
    ["an extra field named like a prototype member", payloadFor(key.deviceId, { toString: "x" })],
    ["v other than 1", payloadFor(key.deviceId, { v: 2 })],
    ["an unknown kind", payloadFor(key.deviceId, { kind: "anything" })],
    ["an unknown decision", payloadFor(key.deviceId, { decision: "forever" })],
    ["a numeric challenge id", payloadFor(key.deviceId, { challenge_id: 5 })],
    ["an empty nonce", payloadFor(key.deviceId, { nonce: "" })],
    ["a statement hash that is not 64 hex", payloadFor(key.deviceId, { statement_sha256: "A".repeat(64) })],
    ["a device id that is not 32 hex", payloadFor(key.deviceId, { device_id: "device" })],
    ["a negative policy revision", payloadFor(key.deviceId, { policy_rev: -1 })],
    ["a decision time given as text", payloadFor(key.deviceId, { decided_at: String(T0) })],
    ["a null helper version", payloadFor(key.deviceId, { helper_version: null })],
    ["an array", [payloadFor(key.deviceId)]],
    ["a string", "always"],
  ];
  for (const [name, value] of refused) assert.equal(verifyDecision(key.publicKeyX963, signedObject(value)), null, name);

  const missing = payloadFor(key.deviceId);
  delete missing.helper_version;
  assert.equal(verifyDecision(key.publicKeyX963, signedObject(missing)), null, "a missing field");
});

test("verifyDecision accepts one encoding only: a validly signed non-canonical text of the same payload is rejected", () => {
  const key = testKey();
  const payload = payloadFor(key.deviceId);
  const canonical = canonicalJson(payload);
  const signedText = (text: string): SignedDecision => ({ payload: text, signature: key.signText(text) });
  assert.ok(verifyDecision(key.publicKeyX963, signedText(canonical)));

  const variants: [string, string][] = [
    ["insertion-order keys", JSON.stringify(payload)],
    ["pretty printing", JSON.stringify(JSON.parse(canonical), null, 1)],
    ["a trailing newline", `${canonical}\n`],
    ["a leading space", ` ${canonical}`],
    ["an escaped letter", canonical.replace('"always"', '"\\u0061lways"')],
    ["a float spelling of an integer", canonical.replace('"policy_rev":7', '"policy_rev":7.0')],
    ["an exponent spelling of an integer", canonical.replace('"policy_rev":7', '"policy_rev":7e0')],
    ["a repeated key", canonical.replace('"v":1}', '"v":1,"v":1}')],
    ["a byte order mark", `\ufeff${canonical}`],
  ];
  for (const [name, text] of variants) {
    assert.notEqual(text, canonical);
    assert.equal(verifyDecision(key.publicKeyX963, signedText(text)), null, name);
  }
});

test("verifyDecision fails closed on malformed keys, signatures and inputs", () => {
  const key = testKey();
  const text = canonicalJson(payloadFor(key.deviceId));
  const signature = key.signText(text);
  const good: SignedDecision = { payload: text, signature };
  assert.ok(verifyDecision(key.publicKeyX963, good));

  const bytes = Buffer.from(key.publicKeyX963, "base64");
  const compressed = Buffer.concat([Buffer.from([0x02]), bytes.subarray(1, 33)]).toString("base64");
  const offCurve = Buffer.from(bytes);
  offCurve[64] ^= 0x01;
  const badKeys = ["", "not base64", compressed, bytes.subarray(0, 64).toString("base64"), offCurve.toString("base64"),
    key.publicKeyX963.replace(/=$/, ""), ` ${key.publicKeyX963}`, bytes.toString("base64url"), bytes.toString("hex")];
  for (const bad of badKeys) assert.equal(verifyDecision(bad, good), null, `key ${JSON.stringify(bad.slice(0, 12))}`);

  const urlSafe = Buffer.from(signature, "base64").toString("base64url");
  const badSignatures = ["", "AAAA", `${signature}\n`, ` ${signature}`, signature.replace(/=+$/, "") + "*", `${signature}AAAA`];
  if (urlSafe !== signature) badSignatures.push(urlSafe);
  for (const bad of badSignatures) assert.equal(verifyDecision(key.publicKeyX963, { payload: text, signature: bad }), null, "signature");

  // A raw (r || s) signature is not DER and is refused.
  const p1363 = sign("sha256", Buffer.from(text), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
  assert.equal(verifyDecision(key.publicKeyX963, { payload: text, signature: p1363 }), null);

  for (const bad of [null, undefined, "x", 5, {}, { payload: text }, { signature }, { payload: 5, signature }, { payload: text, signature: 5 }]) {
    assert.equal(verifyDecision(key.publicKeyX963, bad as unknown as SignedDecision), null);
  }
  assert.equal(verifyDecision(key.publicKeyX963, { payload: "", signature }), null);
  assert.equal(verifyDecision(key.publicKeyX963, { payload: "{", signature: key.signText("{") }), null);
});

// A decision built by the Swift helper's own payload code and signed by CryptoKit with a throwaway software key
// (not a Secure Enclave key). It shows that the two sides agree on the payload text, the hash and the DER encoding.
const cryptoKitVector = {
  publicKeyX963: "BKrS1y0fpVtXyrBbDC816ZDQhCovQHQuoE1HZl5ZQYiHdJEUmXPF2xv0o5eZn1mqfMIx9C3DL7e02utDmAhtR0Y=",
  deviceId: "cfa661bc1ff12095aecd44f220257bfe",
  payload: '{"challenge_id":"ch_000102030405060708090a0b0c0d0e0f","decided_at":1796400002000,"decision":"once",' +
    '"device_id":"cfa661bc1ff12095aecd44f220257bfe","helper_version":"1.0.0","kind":"repo_rule",' +
    '"nonce":"f0e0d0c0b0a090807060504030201000","policy_rev":7,' +
    '"statement_sha256":"d025a34be20d257c1b6c1580918469385c60139b034958b4f07b0ae415fcdb8a","v":1}',
  signature: "MEUCIQDTtjpCP8+7IhnoDkf1er23WrCdckm89Gs/5HNMDGCGtwIgVybtYKq8enVqeHNa8JLkB67PtRv2OLHXAtv5P3vcErE=",
};

test("verifyDecision accepts a decision built and signed by the Swift side (fixed software-key vector)", () => {
  const payload = verifyDecision(cryptoKitVector.publicKeyX963, cryptoKitVector);
  assert.ok(payload);
  assert.equal(payload.decision, "once");
  assert.equal(payload.device_id, cryptoKitVector.deviceId);
  assert.equal(payload.decided_at, 1796400002000);
  assert.equal(payload.statement_sha256, sha256Hex("Repository: example (/Users/me/example)\nCodex may review and edit this repository."));
  assert.equal(deviceIdFor(cryptoKitVector.publicKeyX963), cryptoKitVector.deviceId);
  assert.equal(verifyDecision(cryptoKitVector.publicKeyX963, { ...cryptoKitVector, payload: cryptoKitVector.payload.replace("once", "always") }), null);
});

test("deviceIdFor is the first 32 hex of SHA-256 over the 65-byte key and refuses anything else", () => {
  // The P-256 base point. The Swift self-test derives the same id from the same bytes.
  const basePoint = Buffer.from("046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296" +
    "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", "hex");
  assert.equal(deviceIdFor(basePoint.toString("base64")), "698bea63dc44a344663ff1429aea1084");
  assert.equal(deviceIdFor(basePoint.toString("base64")), createHash("sha256").update(basePoint).digest("hex").slice(0, 32));
  const offCurve = Buffer.from(basePoint);
  offCurve[40] ^= 0x10;
  for (const bad of ["", "AAAA", basePoint.subarray(1).toString("base64"), basePoint.toString("hex"), offCurve.toString("base64"),
    Buffer.concat([Buffer.from([0x03]), basePoint.subarray(1)]).toString("base64")]) {
    assert.throws(() => deviceIdFor(bad), TypeError);
  }
  assert.throws(() => deviceIdFor(undefined as unknown as string), TypeError);
});

// ---- swiftHelper against a fake binary -------------------------------------------------------------------------
//
// The fake is a small Node script written to a temp directory. It records what it was given and prints what the test
// tells it to. These tests spawn a real process with a real time limit, so their challenges are issued at the real
// current time. Nothing here opens a window or touches a key.

// The fake starts through `/usr/bin/env node`, and PATH is one of the few variables the helper is given.
process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`;

const FAKE_HELPER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const behavior = JSON.parse(fs.readFileSync(path.join(__dirname, "behavior.json"), "utf8"));
const argv = process.argv.slice(2);
const observed = { argv, env: Object.keys(process.env).sort(), stdinIsOpen: true };
const at = argv.indexOf("--challenge");
if (at >= 0) {
  const file = argv[at + 1];
  observed.file = file;
  observed.challenge = fs.readFileSync(file, "utf8");
  observed.fileMode = fs.statSync(file).mode & 0o777;
  observed.dirMode = fs.statSync(path.dirname(file)).mode & 0o777;
  observed.dirEntries = fs.readdirSync(path.dirname(file));
}
fs.writeFileSync(path.join(__dirname, "observed.json"), JSON.stringify(observed));
const out = behavior.repeat ? "x".repeat(behavior.repeat) : (behavior.stdout ?? "");
if (behavior.stderr) process.stderr.write(behavior.stderr);
process.stdout.write(out, () => process.exit(behavior.exit ?? 0));
`;

interface Observed {
  argv: string[]; env: string[]; file?: string; challenge?: string; fileMode?: number; dirMode?: number; dirEntries?: string[];
}

function fakeHelper(): {
  root: string; binary: string; keyPath: string; tmpDir: string;
  behave: (behavior: { stdout?: string; exit?: number; repeat?: number; stderr?: string }) => void;
  observed: () => Observed | null;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-helper-test-"));
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  const binary = path.join(binDir, "fake-confirm-helper");
  fs.writeFileSync(binary, FAKE_HELPER, { mode: 0o700 });
  const observedFile = path.join(binDir, "observed.json");
  return {
    root, binary, keyPath: path.join(root, "confirm", "key.blob"), tmpDir: path.join(root, "tmp"),
    behave: behavior => {
      fs.rmSync(observedFile, { force: true });
      fs.writeFileSync(path.join(binDir, "behavior.json"), JSON.stringify(behavior));
    },
    observed: () => fs.existsSync(observedFile) ? JSON.parse(fs.readFileSync(observedFile, "utf8")) as Observed : null,
  };
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

test("swiftHelper.decide passes the challenge in a private file and returns the signed decision", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  const challenge = challengeAt(Date.now(), { detail: "exact content\n\twith a tab" });
  const software = softwareHelper(() => Date.now());
  const signed = await software.decide(challenge);
  assert.equal(signed.status, "decided");
  if (signed.status !== "decided") return;

  fake.behave({ stdout: line({ status: "decided", payload: signed.decision.payload, signature: signed.decision.signature }) });
  const outcome = await helper.decide(challenge);
  assert.deepEqual(outcome, { status: "decided", decision: signed.decision });
  if (outcome.status !== "decided") return;
  assert.ok(verifyDecision(software.publicKeyX963, outcome.decision));

  const seen = fake.observed();
  assert.ok(seen?.file && seen.challenge);
  assert.deepEqual(seen.argv, ["--decide", "--challenge", seen.file, "--key", fake.keyPath]);
  assert.equal(seen.fileMode, 0o600);
  assert.equal(seen.dirMode, 0o700);
  assert.deepEqual(seen.dirEntries, [path.basename(seen.file)]);
  assert.equal(path.dirname(path.dirname(seen.file)), fake.tmpDir);
  assert.equal(fs.statSync(fake.tmpDir).mode & 0o777, 0o700);
  // The file holds exactly the contract fields, as canonical JSON. The helper refuses any other, so the salt stays here.
  const { salt: _, ...contract } = challenge;
  assert.equal(seen.challenge, canonicalJson(contract));
  assert.deepEqual(JSON.parse(seen.challenge), contract);
  // The temp file and its directory are gone once the call returns.
  assert.equal(fs.existsSync(seen.file), false);
  assert.deepEqual(fs.readdirSync(fake.tmpDir), []);
});

test("swiftHelper gives the helper only PATH, HOME, TMPDIR and LANG", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  const planted = { ALIGN_OPENAI_API_KEY: "sk-test-must-not-leak", ALIGN_HOME: "/synthetic/align-home", SSH_AUTH_SOCK: "/synthetic/agent.sock",
    NODE_OPTIONS: "", LANG: "en_US.UTF-8", TMPDIR: process.env.TMPDIR ?? os.tmpdir(), HOME: process.env.HOME ?? fake.root };
  const before = { ...process.env };
  Object.assign(process.env, planted);
  try {
    fake.behave({ stdout: line({ status: "cancelled" }) });
    assert.deepEqual(await helper.decide(challengeAt(Date.now())), { status: "cancelled" });
    const decideEnv = fake.observed()?.env;
    fake.behave({ stdout: line({ status: "error", reason: "key_exists" }), exit: 1 });
    assert.deepEqual(await helper.enroll(challengeAt(Date.now(), { kind: "enroll", choices: ["always"] })), { status: "unavailable" });
    const enrollEnv = fake.observed()?.env;
    for (const env of [decideEnv, enrollEnv]) {
      assert.ok(env);
      // macOS adds __CF_USER_TEXT_ENCODING to every process on its own. Nothing else may appear.
      assert.deepEqual(env.filter(name => name !== "__CF_USER_TEXT_ENCODING"), ["HOME", "LANG", "PATH", "TMPDIR"]);
    }
  } finally {
    for (const name of Object.keys(planted)) {
      if (name in before) process.env[name] = before[name]; else delete process.env[name];
    }
  }
});

test("swiftHelper.decide maps cancelled, timeout and an expired challenge, and removes its temp files each time", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  const cases: [string, { stdout: string; exit?: number }, string][] = [
    ["cancelled", { stdout: line({ status: "cancelled" }) }, "cancelled"],
    ["timeout", { stdout: line({ status: "timeout" }) }, "timeout"],
    ["a challenge that expired before the window opened", { stdout: line({ status: "invalid", reason: "expired" }), exit: 2 }, "timeout"],
    ["another invalid challenge", { stdout: line({ status: "invalid", reason: "statement_hash_mismatch" }), exit: 2 }, "unavailable"],
    ["no key", { stdout: line({ status: "unavailable", reason: "no_key" }), exit: 3 }, "unavailable"],
    ["an unknown status", { stdout: line({ status: "approved" }) }, "unavailable"],
  ];
  for (const [name, behavior, expected] of cases) {
    fake.behave(behavior);
    assert.deepEqual(await helper.decide(challengeAt(Date.now())), { status: expected }, name);
    assert.ok(fake.observed(), `${name}: the helper ran`);
    assert.deepEqual(fs.readdirSync(fake.tmpDir), [], `${name}: temp files removed`);
  }
});

test("swiftHelper.decide is unavailable on malformed output, a failing exit, oversized output and a missing binary", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  const software = softwareHelper(() => Date.now());
  const challenge = challengeAt(Date.now());
  const signed = await software.decide(challenge);
  assert.equal(signed.status, "decided");
  if (signed.status !== "decided") return;
  const decided = { status: "decided", payload: signed.decision.payload, signature: signed.decision.signature };

  const malformed: [string, { stdout?: string; exit?: number; repeat?: number; stderr?: string }][] = [
    ["no output", { stdout: "" }],
    ["text that is not JSON", { stdout: "approved\n" }],
    ["no final newline", { stdout: JSON.stringify(decided) }],
    ["two lines", { stdout: line(decided) + line(decided) }],
    ["a log line before the result", { stdout: `starting\n${line(decided)}` }],
    ["a JSON array", { stdout: line([decided]) }],
    ["a JSON string", { stdout: line("decided") }],
    ["decided without a signature", { stdout: line({ status: "decided", payload: decided.payload }) }],
    ["decided with an empty payload", { stdout: line({ ...decided, payload: "" }) }],
    ["decided with a non-text signature", { stdout: line({ ...decided, signature: 5 }) }],
    ["decided but a failing exit status", { stdout: line(decided), exit: 1 }],
    ["cancelled but a failing exit status", { stdout: line({ status: "cancelled" }), exit: 3 }],
    ["a failing exit with no line", { stdout: "", exit: 1, stderr: "the helper failed\n" }],
    ["oversized output", { repeat: 200_000 }],
    ["an oversized line that would otherwise be valid", { stdout: line({ ...decided, padding: "p".repeat(70_000) }) }],
  ];
  for (const [name, behavior] of malformed) {
    fake.behave(behavior);
    assert.deepEqual(await helper.decide(challenge), { status: "unavailable" }, name);
    assert.deepEqual(fs.readdirSync(fake.tmpDir), [], `${name}: temp files removed`);
  }

  const missing = swiftHelper({ ...fake, binary: path.join(fake.root, "bin", "no-such-helper") });
  assert.deepEqual(await missing.decide(challenge), { status: "unavailable" });
  assert.deepEqual(fs.readdirSync(fake.tmpDir), []);
  const notExecutable = path.join(fake.root, "bin", "not-executable");
  fs.writeFileSync(notExecutable, FAKE_HELPER, { mode: 0o600 });
  assert.deepEqual(await swiftHelper({ ...fake, binary: notExecutable }).decide(challenge), { status: "unavailable" });
  assert.deepEqual(fs.readdirSync(fake.tmpDir), []);
});

test("swiftHelper.decide does not start the helper for an expired or malformed challenge", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  fake.behave({ stdout: line({ status: "cancelled" }) });
  assert.deepEqual(await helper.decide(challengeAt(Date.now() - 300_000)), { status: "timeout" });
  assert.equal(fake.observed(), null);
  assert.deepEqual(await helper.decide(challengeAt(Date.now(), { expiresAt: Number.NaN })), { status: "unavailable" });
  assert.deepEqual(await helper.decide(challengeAt(Date.now(), { policyRev: 1.5 })), { status: "unavailable" });
  assert.equal(fake.observed(), null);
  if (fs.existsSync(fake.tmpDir)) assert.deepEqual(fs.readdirSync(fake.tmpDir), []);
});

test("swiftHelper.decide cuts an oversized detail short with a note, and never the statement", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  fake.behave({ stdout: line({ status: "cancelled" }) });
  const detail = "line of exact content \u00e9\n".repeat(140_000); // about 3.4 MB
  const challenge = challengeAt(Date.now(), { detail });
  assert.deepEqual(await helper.decide(challenge), { status: "cancelled" });
  const seen = fake.observed();
  assert.ok(seen?.challenge);
  assert.ok(Buffer.byteLength(seen.challenge, "utf8") <= 2 * 1024 * 1024);
  const written = JSON.parse(seen.challenge) as Challenge;
  assert.equal(written.statement, challenge.statement);
  assert.equal(written.statementSha256, challenge.statementSha256);
  assert.ok(written.detail && written.detail.length < detail.length);
  assert.ok(detail.startsWith(written.detail.slice(0, 1000)));
  assert.match(written.detail, /\(Cut short here\. The full content is longer than this window can show\.\)$/);

  // An unpaired surrogate in the detail would make the helper refuse the file, so it is replaced before writing.
  fake.behave({ stdout: line({ status: "cancelled" }) });
  assert.deepEqual(await helper.decide(challengeAt(Date.now(), { detail: "a\ud800b" })), { status: "cancelled" });
  assert.equal((JSON.parse(fake.observed()?.challenge ?? "{}") as Challenge).detail, "a�b");

  // Unsafe bidi/control scalars are stripped from detail, which says so, and CRLF is normalized, while tabs and newlines stay.
  fake.behave({ stdout: line({ status: "cancelled" }) });
  assert.deepEqual(await helper.decide(challengeAt(Date.now(), { detail: "line1\r\n\tline2 \u202e\u2066\u0000\u0085\u2028end" })), { status: "cancelled" });
  assert.equal((JSON.parse(fake.observed()?.challenge ?? "{}") as Challenge).detail, "(Not shown in it: 5 invisible or control characters.)\n\nline1\n\tline2 end");

  // A statement that is itself too large cannot be shortened, so nothing is shown.
  fake.behave({ stdout: line({ status: "cancelled" }) });
  const huge = "x".repeat(2 * 1024 * 1024 + 10);
  assert.deepEqual(await helper.decide(challengeAt(Date.now(), { statement: huge })), { status: "unavailable" });
  assert.equal(fake.observed(), null);
});

test("swiftHelper.enroll shows the enrollment window and returns the new key with the decision it signed", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  const key = testKey();
  const challenge = challengeAt(Date.now(), { kind: "enroll", choices: ["always"], statement: "Create the approval key for Align on this Mac." });
  const payload = canonicalJson({
    v: 1, kind: "enroll", challenge_id: challenge.id, nonce: challenge.nonce, statement_sha256: challenge.statementSha256, decision: "always",
    device_id: key.deviceId, policy_rev: challenge.policyRev, decided_at: challenge.issuedAt + 1_000, helper_version: "1.1.0",
  });
  const decision = { payload, signature: key.signText(payload) };
  const enrolled = { status: "enrolled", device_id: key.deviceId, public_key_x963: key.publicKeyX963, ...decision, helper_version: "1.1.0" };
  fake.behave({ stdout: line(enrolled) });
  const outcome = await helper.enroll(challenge);
  assert.deepEqual(outcome, { status: "enrolled", deviceId: key.deviceId, publicKeyX963: key.publicKeyX963, decision });
  assert.ok(outcome.status === "enrolled" && verifyDecision(key.publicKeyX963, outcome.decision));

  // The window gets the challenge the same way a decision does: a private file, removed afterwards.
  const seen = fake.observed();
  assert.ok(seen?.file && seen.challenge);
  assert.deepEqual(seen.argv, ["--enroll", "--challenge", seen.file, "--key", fake.keyPath, "--force"]);
  assert.equal(seen.fileMode, 0o600);
  assert.equal(seen.dirMode, 0o700);
  const { salt: _, ...contract } = challenge;
  assert.equal(seen.challenge, canonicalJson(contract));
  assert.equal(fs.existsSync(seen.file), false);
  assert.deepEqual(fs.readdirSync(fake.tmpDir), []);

  // A window that was closed or ran out is reported as that, and nothing else counts as a key.
  fake.behave({ stdout: line({ status: "cancelled" }) });
  assert.deepEqual(await helper.enroll(challenge), { status: "cancelled" });
  fake.behave({ stdout: line({ status: "timeout" }) });
  assert.deepEqual(await helper.enroll(challenge), { status: "timeout" });
  fake.behave({ stdout: line({ status: "invalid", reason: "expired" }), exit: 2 });
  assert.deepEqual(await helper.enroll(challenge), { status: "timeout" });
  const refused: [string, { stdout?: string; exit?: number }][] = [
    ["an id that belongs to another key", { stdout: line({ ...enrolled, device_id: testKey().deviceId }) }],
    ["a key that is not a P-256 point", { stdout: line({ ...enrolled, public_key_x963: "AAAA" }) }],
    ["no Secure Enclave", { stdout: line({ status: "unavailable", reason: "no_secure_enclave" }), exit: 3 }],
    ["enrolled but a failing exit status", { stdout: line(enrolled), exit: 1 }],
    ["a missing public key", { stdout: line({ ...enrolled, public_key_x963: undefined }) }],
    ["a key with no signed decision, as an older helper answered", { stdout: line({ status: "enrolled", device_id: key.deviceId, public_key_x963: key.publicKeyX963, helper_version: "1.0.0" }) }],
    ["an empty signature", { stdout: line({ ...enrolled, signature: "" }) }],
    ["an older helper that does not know the option", { stdout: line({ status: "invalid", reason: "arguments" }), exit: 2 }],
    ["malformed output", { stdout: "enrolled\n" }],
  ];
  for (const [name, behavior] of refused) {
    fake.behave(behavior);
    assert.deepEqual(await helper.enroll(challenge), { status: "unavailable" }, name);
  }
  assert.deepEqual(await swiftHelper({ ...fake, binary: path.join(fake.root, "bin", "no-such-helper") }).enroll(challenge), { status: "unavailable" });
  // A challenge that has already run out shows no window at all.
  fake.behave({ stdout: line(enrolled) });
  assert.deepEqual(await helper.enroll(challengeAt(Date.now() - 200_000, { kind: "enroll", choices: ["always"] })), { status: "timeout" });
  assert.equal(fake.observed(), null);
});

test("when the helper says when its window was shown, that goes with the outcome, and a value that is not a time is dropped", async () => {
  const fake = fakeHelper();
  const helper = swiftHelper(fake);
  const challenge = challengeAt(Date.now());
  const software = softwareHelper(() => Date.now());
  const signed = await software.decide(challenge);
  assert.equal(signed.status, "decided");
  if (signed.status !== "decided") return;
  const decided = { status: "decided", payload: signed.decision.payload, signature: signed.decision.signature };

  fake.behave({ stdout: line({ ...decided, shown_at: 1_764_000_000_123, active_at: 1_764_000_000_150 }) });
  assert.deepEqual(await helper.decide(challenge), { status: "decided", decision: signed.decision, window: { shownAt: 1_764_000_000_123, activeAt: 1_764_000_000_150 } });
  // Shown, and the helper never became the active program.
  fake.behave({ stdout: line({ status: "cancelled", shown_at: 1_764_000_000_123 }) });
  assert.deepEqual(await helper.decide(challenge), { status: "cancelled", window: { shownAt: 1_764_000_000_123, activeAt: null } });
  fake.behave({ stdout: line({ status: "timeout", shown_at: 1_764_000_000_123, active_at: "soon" }) });
  assert.deepEqual(await helper.decide(challenge), { status: "timeout", window: { shownAt: 1_764_000_000_123, activeAt: null } });
  fake.behave({ stdout: line({ status: "cancelled", shown_at: 1_764_000_000_123 }) });
  assert.deepEqual(await helper.enroll(challengeAt(Date.now(), { kind: "enroll", choices: ["always"] })), { status: "cancelled", window: { shownAt: 1_764_000_000_123, activeAt: null } });

  // Anything that is not a whole number of milliseconds is not a time, and the outcome stands without one.
  for (const shownAt of ["1764000000123", 1.5, -1, 0, null, Number.MAX_SAFE_INTEGER + 2, { at: 1 }]) {
    fake.behave({ stdout: line({ ...decided, shown_at: shownAt, active_at: 1_764_000_000_150 }) });
    assert.deepEqual(await helper.decide(challenge), { status: "decided", decision: signed.decision }, JSON.stringify(shownAt));
  }
  // A window that could not be shown has no time, whatever the line says.
  fake.behave({ stdout: line({ status: "unavailable", reason: "no_window_session", shown_at: 1_764_000_000_123 }), exit: 3 });
  assert.deepEqual(await helper.decide(challenge), { status: "unavailable" });
});

test("a challenge folder left by a process that ended while its window was open is removed once no window can still use it", async () => {
  const fake = fakeHelper();
  fs.mkdirSync(fake.tmpDir, { recursive: true, mode: 0o700 });
  const left = (name: string, ageMs: number): string => {
    const dir = path.join(fake.tmpDir, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, "challenge.json"), "{\"detail\":\"synthetic request text\"}", { mode: 0o600 });
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, at, at);
    return dir;
  };
  const old = left("challenge-old", 16 * 60_000);
  const recent = left("challenge-recent", 60_000);
  const other = left("merge-old", 16 * 60_000);
  const helper = swiftHelper(fake);
  assert.equal(fs.existsSync(old), false, "no window lasts this long, so nothing can still read it");
  assert.equal(fs.existsSync(recent), true, "another process may still be showing it");
  assert.equal(fs.existsSync(other), true, "only challenge folders are this helper's");

  // A new window in a process that keeps running clears what has gone stale since.
  fs.utimesSync(recent, new Date(Date.now() - 16 * 60_000), new Date(Date.now() - 16 * 60_000));
  fake.behave({ stdout: line({ status: "cancelled" }) });
  assert.deepEqual(await helper.decide(challengeAt(Date.now())), { status: "cancelled" });
  assert.deepEqual(fs.readdirSync(fake.tmpDir), ["merge-old"]);
});

test("a process that exits while a window is open closes the window and removes its challenge", async () => {
  const fake = fakeHelper();
  const pidFile = path.join(fake.root, "helper.pid");
  // This helper shows its window and waits for a person who never comes.
  fs.writeFileSync(fake.binary, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => {}, 60_000);
`, { mode: 0o700 });
  const host = path.join(fake.root, "host.ts");
  const helperModule = path.join(PACKAGE_DIR, "src", "supervision", "v3", "helper.ts");
  fs.writeFileSync(host, `import fs from "node:fs";
import { swiftHelper } from ${JSON.stringify(helperModule)};
const helper = swiftHelper(${JSON.stringify({ binary: fake.binary, keyPath: fake.keyPath, tmpDir: fake.tmpDir })});
void helper.decide(${JSON.stringify(challengeAt(Date.now()))});
const waitForWindow = setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)})) { clearInterval(waitForWindow); process.exit(0); } }, 20);
`);
  const exited = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", path.join(PACKAGE_DIR, "test", "hermetic.ts"), host], { stdio: "ignore", env: process.env });
    child.on("error", reject);
    child.on("exit", code => resolve(code));
  });
  assert.equal(exited, 0);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(alive(), false, "the helper does not outlive the process that asked");
  assert.deepEqual(fs.readdirSync(fake.tmpDir), []);
});
