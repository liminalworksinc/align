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

test("secrets in the short forms of common tools are redacted", () => {
  const cases: [string, string][] = [
    ["curl -u admin:hunter2 https://h.test", "curl -u admin:[REDACTED] https://h.test"],
    ["curl -sSu 'admin:hunter2 x' https://h.test", "curl -sSu 'admin:[REDACTED]' https://h.test"],
    ["curl https://h.test --user admin:hunter2", "curl https://h.test --user admin:[REDACTED]"],
    ["curl -u hunter2: https://h.test", "curl -u [REDACTED]: https://h.test"],
    ["mysql -uroot -phunter2 shop", "mysql -uroot -p[REDACTED] shop"],
    ["mysqldump -h db -p'hunter2' shop", "mysqldump -h db -p[REDACTED] shop"],
    ["sshpass -p hunter2 ssh host", "sshpass -p [REDACTED] ssh host"],
    ["docker login -u me -p hunter2 reg.test", "docker login -u me -p [REDACTED] reg.test"],
    ["MYSQL_PWD=hunter2 mysql shop", "MYSQL_PWD=[REDACTED] mysql shop"],
    ["export STRIPE_KEY=hunter2", "export STRIPE_KEY=[REDACTED]"],
    ["ENCRYPTION_KEY='hunter2' npm start", "ENCRYPTION_KEY=[REDACTED] npm start"],
    ['{"encryption_key": "hunter2"}', '{"encryption_key": "[REDACTED]"}'],
  ];
  for (const [from, to] of cases) assert.equal(scrubText(from), to);
  assert.deepEqual(scrubValue({ env: { STRIPE_KEY: "x", MYSQL_PWD: "y" } }), { env: { STRIPE_KEY: "[REDACTED]", MYSQL_PWD: "[REDACTED]" } });
});

test("more provider tokens are redacted wherever they stand", () => {
  for (const s of [fake("hf_", 34), fake("lin_api_", 40), fake("xapp-1-A0-", 40, "1"), fake("whsec_", 32), "SG." + "a".repeat(22) + "." + "b".repeat(43), fake("ya29.", 60), "FlyV1 " + fake("fm2_", 80)]) {
    const secret = s.replace("FlyV1 ", "");
    const out = scrubText(`the value is ${s} here`);
    assert.ok(!out.includes(secret) && out.includes("[REDACTED] here"), out);
  }
});

test("ordinary commands and text stay as they are", () => {
  const plain = [
    "mkdir -p src/deep/folder && cp -p a.txt b.txt", "mysql -P 3306 -u root -p shop", "mysql --port 3306 --protocol tcp shop", "python3 -u run.py a:b", "sort -u names.txt",
    "curl -sS https://h.test/a:b -o out.json", "curl has a flag -u that takes a user name", "docker run -p 8080:80 web", "docker build . && mkdir -p x", "ssh -p 2222 host",
    "PWD=/work/site OLDPWD=/work", "SORT_KEY=name PRIMARY_KEY=id DB_FOREIGN_KEY=user_id SSH_PUBLIC_KEY=x", '{"issue_key": "ENG-12", "sort_key": "name", "max_tokens": 100}',
    "from huggingface_hub import hf_hub_download", "the SG. region and ya29. are short", "the monkey=1 keyboard=us", "git commit -m 'Rename the KEY column'",
  ];
  for (const s of plain) assert.equal(scrubText(s), s);
  assert.deepEqual(scrubValue({ PWD: "/work", cache_key: "k", PRIMARY_KEY: "id" }), { PWD: "/work", cache_key: "k", PRIMARY_KEY: "id" });
});

test("the tool patterns stay linear on repeated command names and long key names", () => {
  for (const s of ["curl ".repeat(40_000), "mysql -".repeat(30_000), "docker login ".repeat(15_000), "A_".repeat(100_000), "_KEY".repeat(50_000), "sshpass -p".repeat(20_000)]) {
    const t = performance.now();
    scrubText(s);
    const ms = performance.now() - t;
    assert.ok(ms < 500, `${ms.toFixed(0)}ms on a ${s.length}-char input`);
  }
});
