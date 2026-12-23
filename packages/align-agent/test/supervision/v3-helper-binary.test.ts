// The built approval helper itself, in the modes that need no person: its self-test, and every refusal that must
// happen before a window opens or a key is made. A window that is answered by a person is outside what a test can do.
// Every key path here is in a temporary directory, and no case here can open a window: each one is refused first.
//
// Skipped when the helper has not been built, unless ALIGN_V3_HELPER_REQUIRED=1, which turns the skip into a failure.
// Build it with `npm run build:confirm-helper`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";
import { swiftHelper } from "../../src/supervision/v3/helper.ts";
import { contentNonce, enrollStatement } from "../../src/supervision/v3/statement.ts";
import type { Challenge } from "../../src/supervision/v3/types.ts";

const PACKAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "align-confirm-helper");
const built = path.join(PACKAGE, ".build", "release", "align-confirm-helper");
const binary = process.env.ALIGN_CONFIRM_HELPER_BINARY || (fs.existsSync(built) ? built : "");
const usable = process.platform === "darwin" && binary !== "" && fs.existsSync(binary);
const required = process.env.ALIGN_V3_HELPER_REQUIRED === "1";
const skip = usable ? false : "the approval helper is not built; run `npm run build:confirm-helper`, or set ALIGN_V3_HELPER_REQUIRED=1 to require it";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-helper-binary-")));
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
function challenge(over: Partial<Challenge> = {}): Challenge {
  const statement = over.statement ?? enrollStatement();
  const issuedAt = over.issuedAt ?? Date.now();
  return {
    v: 1, id: "ch_" + "a".repeat(64), nonce: contentNonce("00", over.detail), salt: "00", kind: "enroll", issuedAt, expiresAt: issuedAt + 120_000, policyRev: 1,
    statement, statementSha256: sha256Hex(statement), choices: ["always"], ...over,
  };
}
let files = 0;
function challengeFile({ salt: _, ...fields }: Challenge): string {
  const file = path.join(root, `challenge-${files++}.json`);
  fs.writeFileSync(file, canonicalJson(fields), { mode: 0o600 }); // As swiftHelper writes it: the salt stays with the service.
  return file;
}
/** Run the helper with a short limit. A case that opened a window would be killed here and fail on its status. */
function run(args: string[]): { status: number | null; line: Record<string, unknown> | null; stderr: string } {
  const done = spawnSync(binary, args, { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root } });
  let line: Record<string, unknown> | null = null;
  try { line = JSON.parse(done.stdout.trim()) as Record<string, unknown>; } catch { /* not one JSON line */ }
  return { status: done.status, line, stderr: done.stderr };
}

test("the helper is built when it is required", () => {
  if (required) assert.ok(usable, "ALIGN_V3_HELPER_REQUIRED=1 but the approval helper is not built");
});

test("the built helper passes its own self-test against the shared vectors", { skip }, () => {
  const done = spawnSync(binary, ["--self-test", "--vectors", path.join(PACKAGE, "vectors.json")], { encoding: "utf8", timeout: 60_000 });
  assert.equal(done.status, 0, done.stdout.split("\n").filter(line => line.startsWith("FAIL")).join("\n"));
  assert.match(done.stdout, /self-test: \d{3,} passed, 0 failed/);
});

test("the built helper embeds an Info.plist naming Align for macOS Touch ID prompts", { skip }, () => {
  const otool = spawnSync("otool", ["-P", binary], { encoding: "utf8", timeout: 10_000 });
  assert.equal(otool.status, 0, otool.stderr);
  assert.match(otool.stdout, /<key>CFBundleDisplayName<\/key>\s*<string>Align<\/string>/);
  assert.match(otool.stdout, /<key>CFBundleName<\/key>\s*<string>Align<\/string>/);
  assert.match(otool.stdout, /<key>CFBundleIdentifier<\/key>\s*<string>io\.theliminalspace\.align\.confirm<\/string>/);
  assert.match(otool.stdout, /<key>LSUIElement<\/key>\s*<true\/>/);
});

test("the built helper makes no approval key without a challenge it can show", { skip }, () => {
  const keyPath = path.join(root, "confirm-a", "key.blob");
  const refused: [string, string[], string][] = [
    ["no challenge at all, as the earlier helper was called", ["--enroll", "--key", keyPath, "--force"], "arguments"],
    ["no challenge at all", ["--enroll", "--key", keyPath], "arguments"],
    ["a challenge file that does not exist", ["--enroll", "--challenge", path.join(root, "absent.json"), "--key", keyPath], "unreadable"],
    ["a challenge that has run out", ["--enroll", "--challenge", challengeFile(challenge({ issuedAt: Date.now() - 300_000 })), "--key", keyPath], "expired"],
    ["a challenge of another kind", ["--enroll", "--challenge", challengeFile(challenge({ kind: "repo_rule" })), "--key", keyPath], "bad_kind"],
    ["a challenge for resuming", ["--enroll", "--challenge", challengeFile(challenge({ kind: "resume" })), "--key", keyPath], "bad_kind"],
    ["a challenge that offers Allow once", ["--enroll", "--challenge", challengeFile(challenge({ choices: ["always", "once"] })), "--key", keyPath], "bad_kind"],
    ["a challenge that offers only Allow once", ["--enroll", "--challenge", challengeFile(challenge({ choices: ["once"] })), "--key", keyPath], "bad_kind"],
    ["a statement that does not match its hash", ["--enroll", "--challenge", challengeFile(challenge({ statementSha256: "0".repeat(64) })), "--key", keyPath], "statement_hash_mismatch"],
    ["a statement with a direction override", ["--enroll", "--challenge", challengeFile(challenge({ statement: "Create ‮yek" })), "--key", keyPath], "statement_unsafe_text"],
  ];
  for (const [name, args, reason] of refused) {
    const done = run(args);
    assert.equal(done.status, 2, `${name}: ${done.stderr}`);
    assert.equal(done.line?.status, "invalid", name);
    if (reason !== "arguments") assert.equal(done.line?.reason, reason, name);
    assert.equal(fs.existsSync(keyPath), false, `${name}: no key file`);
    assert.equal(fs.existsSync(path.dirname(keyPath)), false, `${name}: no key folder`);
  }
});

test("the built helper never lets a key already in use sign an enrollment", { skip }, () => {
  // No key file is needed to see this: the kind is refused before the key is looked at.
  const keyPath = path.join(root, "confirm-b", "key.blob");
  const done = run(["--decide", "--challenge", challengeFile(challenge()), "--key", keyPath]);
  assert.equal(done.status, 2, done.stderr);
  assert.deepEqual([done.line?.status, done.line?.reason], ["invalid", "bad_kind"]);
  // A decision of any other kind needs the key, and there is none here.
  const noKey = run(["--decide", "--challenge", challengeFile(challenge({ kind: "resume", statement: "Resume Align on this Mac." })), "--key", keyPath]);
  assert.notEqual(noKey.status, 0);
  assert.notEqual(noKey.line?.status, "decided");
  assert.equal(fs.existsSync(keyPath), false);
});

test("the built helper starts and reads its challenge in a few milliseconds", { skip }, () => {
  // The part of the window's time that can be measured with nobody at the screen: the process starting, reading the
  // challenge and checking it. This challenge has run out, so the helper stops there, before the key and the window.
  const file = challengeFile(challenge({ kind: "resume", statement: "Resume Align on this Mac.", issuedAt: Date.now() - 300_000 }));
  const args = ["--decide", "--challenge", file, "--key", path.join(root, "confirm-t", "key.blob")];
  const ms: number[] = [];
  for (let n = 0; n < 21; n++) {
    const started = performance.now();
    const done = run(args);
    ms.push(performance.now() - started);
    assert.deepEqual([done.status, done.line?.status, done.line?.reason], [2, "invalid", "expired"]);
  }
  ms.sort((a, b) => a - b);
  console.log(`helper start to refusal: runs=21 p50=${ms[10].toFixed(0)}ms p95=${ms[19].toFixed(0)}ms max=${ms[20].toFixed(0)}ms`);
  assert.ok(ms[10] < 100, `p50 was ${ms[10].toFixed(0)} ms`);
});

test("the daemon's helper client reports those refusals as no key and no decision", { skip }, async () => {
  const helper = swiftHelper({ binary, keyPath: path.join(root, "confirm-c", "key.blob"), tmpDir: path.join(root, "tmp") });
  assert.deepEqual(await helper.enroll(challenge({ issuedAt: Date.now() - 300_000 })), { status: "timeout" });
  assert.deepEqual(await helper.enroll(challenge({ kind: "repo_rule" })), { status: "unavailable" });
  assert.deepEqual(await helper.enroll(challenge({ choices: ["always", "once"] })), { status: "unavailable" });
  assert.deepEqual(await helper.decide(challenge()), { status: "unavailable" });
  assert.equal(fs.existsSync(path.join(root, "confirm-c")), false);
  assert.deepEqual(fs.readdirSync(path.join(root, "tmp")), [], "each challenge file is removed");
});

test("the built helper refuses unsafe bidi/control scalars in detail and insecure key parent directories", { skip }, () => {
  const keyPath = path.join(root, "confirm-d", "key.blob");
  for (const [name, detail] of [
    ["bidi override", "diff \u202etxt.file"],
    ["carriage return", "a\r\nb"],
    ["NUL", "a\u0000b"],
    ["isolate", "a\u2066b"],
  ] as const) {
    const done = run(["--decide", "--challenge", challengeFile(challenge({ kind: "repo_rule", statement: "Repository: example (/x)\nCodex may review.", choices: ["always", "once"], detail })), "--key", keyPath]);
    assert.equal(done.status, 2, name);
    assert.deepEqual([done.line?.status, done.line?.reason], ["invalid", "detail_unsafe_text"], name);
  }

  // Group/world-readable parent directory is refused before reading the key file.
  const openDir = path.join(root, "confirm-open");
  fs.mkdirSync(openDir, { mode: 0o755 });
  fs.chmodSync(openDir, 0o755);
  const openKey = path.join(openDir, "key.blob");
  fs.writeFileSync(openKey, "not-a-real-key", { mode: 0o600 });
  const openRes = run(["--public-key", "--key", openKey]);
  assert.notEqual(openRes.status, 0);
  assert.equal(openRes.line?.status, "unavailable");

  // Symlinked parent directory is refused before reading the key file.
  const privateDir = path.join(root, "confirm-real");
  fs.mkdirSync(privateDir, { mode: 0o700 });
  fs.chmodSync(privateDir, 0o700);
  fs.writeFileSync(path.join(privateDir, "key.blob"), "not-a-real-key", { mode: 0o600 });
  const linkDir = path.join(root, "confirm-link");
  fs.symlinkSync(privateDir, linkDir);
  const linkRes = run(["--public-key", "--key", path.join(linkDir, "key.blob")]);
  assert.notEqual(linkRes.status, 0);
  assert.equal(linkRes.line?.status, "unavailable");
});
