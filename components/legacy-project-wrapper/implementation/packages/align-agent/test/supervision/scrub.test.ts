import { test } from "node:test";
import assert from "node:assert/strict";
import { redactArgs, redactError, scrubText, scrubValue, truncateBytes, ARGS_MAX_BYTES, ERROR_MAX_CHARS } from "../../src/supervision/scrub.ts";

// Synthetic credentials built at runtime so no literal secret-shaped string sits in the repo.
const fake = (prefix: string, n: number, ch = "a") => prefix + ch.repeat(n);

test("provider keys and tokens are redacted", () => {
  const secrets = [
    fake("sk-ant-api03-", 40),
    fake("sk-proj-", 40),
    fake("sk-", 48),
    fake("ghp_", 36),
    fake("github_pat_", 40),
    fake("xoxb-", 30, "1"),
    fake("AIza", 35, "B"),
    "AKIA" + "ABCDEFGHIJKLMNOP",
    fake("sk_live_", 24),
    fake("npm_", 36),
    "eyJ" + "a".repeat(20) + "." + "b".repeat(20) + "." + "c".repeat(20),
  ];
  for (const s of secrets) {
    const out = scrubText(`curl -d key=${s} https://example.test`);
    assert.ok(!out.includes(s), `leaked: ${s} -> ${out}`);
    assert.ok(out.includes("[REDACTED]"));
  }
});

test("bearer tokens, basic auth, URL credentials and AWS secrets are redacted", () => {
  const tok = "abc123DEF456ghi789";
  assert.equal(scrubText(`Authorization: Bearer ${tok}`), "Authorization: Bearer [REDACTED]");
  assert.ok(!scrubText(`curl https://user:${tok}@host.test/x`).includes(tok));
  const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY";
  assert.ok(!scrubText(`aws_secret_access_key = ${aws}`).includes(aws));
  assert.ok(!scrubText("-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----").includes("MIIabc"));
});

test(".env style assignments and CLI flags are redacted, harmless keys are not", () => {
  const out = scrubText("DATABASE_PASSWORD=hunter2 OPENAI_API_KEY='x1y2z3' MAX_TOKENS=4096 mysql --password s3cret");
  assert.ok(!out.includes("hunter2") && !out.includes("x1y2z3") && !out.includes("s3cret"), out);
  assert.ok(out.includes("MAX_TOKENS=4096"), out);
  const json = scrubText('{"api_key": "k-123", "max_tokens": 100, "github_token": "t-9"}');
  assert.ok(!json.includes("k-123") && !json.includes("t-9"), json);
  assert.ok(json.includes('"max_tokens": 100'), json);
});

test("object values under secret keys are redacted regardless of shape", () => {
  const v = scrubValue({ command: "ls", env: { STRIPE_SECRET: "plain", HOME: "/h" }, headers: { authorization: "x" }, max_tokens: 5 }) as any;
  assert.equal(v.env.STRIPE_SECRET, "[REDACTED]");
  assert.equal(v.env.HOME, "/h");
  assert.equal(v.headers.authorization, "[REDACTED]");
  assert.equal(v.max_tokens, 5);
});

test("args are capped at 2KB after scrubbing, on a code point boundary", () => {
  const big = { content: "é".repeat(5000) + fake("sk-ant-", 40) };
  const out = redactArgs(big)!;
  assert.ok(Buffer.byteLength(out) <= ARGS_MAX_BYTES, `${Buffer.byteLength(out)}`);
  assert.ok(!out.includes("�"));
  assert.ok(out.endsWith("...[truncated]"));
  assert.equal(truncateBytes("short", 10), "short");
});

test("error summaries are scrubbed, single-line and at most 300 chars", () => {
  const e = redactError(`fatal: auth failed for Bearer ${"z".repeat(30)}\n${"x".repeat(1000)}`)!;
  assert.ok(e.length <= ERROR_MAX_CHARS);
  assert.ok(!e.includes("zzzzzzzz"));
  assert.ok(!e.includes("\n"));
  assert.equal(redactError(null), null);
});

test("scrubbing stays linear on adversarial input (long identifier runs, scheme-like runs)", () => {
  const nasty = ["a".repeat(200_000), "x".repeat(100_000) + "://", ("tokentoken" + "_").repeat(20_000), "-".repeat(100_000)];
  for (const s of nasty) {
    const t = performance.now();
    scrubText(s);
    redactArgs({ content: s });
    const ms = performance.now() - t;
    assert.ok(ms < 250, `${ms.toFixed(0)}ms on a ${s.length}-char input`);
  }
});

test("the key and URL patterns still match after anchoring", () => {
  assert.equal(scrubText('{"github_token": "abc"}'), '{"github_token": "[REDACTED]"}');
  assert.equal(scrubText("x=https://u:p4ss@h.test"), "x=https://u:[REDACTED]@h.test");
});
