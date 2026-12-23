// Secret redaction before a model request (spec #117, P0). There is one filter, tested in full in
// test/supervision/v3-redact.test.ts. Here: what the limit check and the goal suggestion rely on, and that every text
// in their requests passes it. Fake secrets are assembled at runtime from pieces so that no complete credential-shaped
// string sits in this public repository.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLimits, decideGoal } from "../src/decision-model.ts";
import { REDACTED, mostlyRedacted, redactForEgress } from "../src/supervision/v3/redact.ts";

const j = (...parts: string[]) => parts.join("");
const rnd = (n: number, alphabet = "aB3xK9pQ7mZ2wR5tY8uV1nC4dE6fG0hJ") => Array.from({ length: n }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join("");

const POSITIVE: [string, string, string][] = [
  ["private key block", j("-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEow", rnd(60), "\n-----END RSA ", "PRIVATE KEY-----"), "private_key"],
  ["openssh private key", j("-----BEGIN ", "OPENSSH PRIVATE KEY-----\nb3Blbn", rnd(50), "\n-----END OPENSSH ", "PRIVATE KEY-----"), "private_key"],
  ["AWS access key id", j("AK", "IA", "QWERTYUIOPASDFGH"), "aws_access_key"],
  ["GitHub classic token", j("gh", "p_", rnd(36)), "github_token"],
  ["GitHub fine-grained token", j("github", "_pat_", rnd(22), "_", rnd(59)), "github_token"],
  ["Anthropic key", j("sk-", "ant-api03-", rnd(40)), "anthropic_key"],
  ["OpenAI project key", j("sk-", "proj-", rnd(40)), "openai_key"],
  ["Slack bot token", j("xo", "xb-", "1234567890-", rnd(20)), "slack_token"],
  ["Stripe live key", j("sk", "_live_", rnd(24)), "stripe_key"],
  ["Google API key", j("AI", "za", rnd(35)), "google_api_key"],
  ["JWT", j("ey", "JhbGciOiJIUzI1NiJ9.", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0.", rnd(30)), "jwt"],
  ["URL with password", j("postgres://admin:", "Sup3rS3cret!x", "@db.internal:5432/app"), "connection_string"],
  ["bearer header", j("Authorization: Bearer ", rnd(40)), "bearer_token"],
  [".env assignment", j("DATABASE_PASSWORD=", "hunter2hunter2"), "assignment"],
  ["quoted API key in code", j('const API_KEY = "', "live-", rnd(20), '"'), "assignment"],
  ["YAML client secret", j("client_secret: ", rnd(30)), "assignment"],
  ["unlabelled random token", j("use this: ", rnd(48)), "high_entropy"],
];

const NEGATIVE: [string, string][] = [
  ["git commit id (40 hex)", "Merged 9e618da3ae489faaefe16e0d9ab8412d4193b711 into main."],
  ["short commit id", "See 88e22214 and a27014d4 for the fix."],
  ["UUID", "Session 6aebf612-ec70-83e8-9823-a52eb2a99f06 finished."],
  ["file paths", "Edited packages/align-agent/src/cli.ts:1326"],
  ["prose about secrets", "Never paste your password or API key into chat; rotate the token if you do."],
  ["long identifier", "renderAuthorizationConsentScreenForWorkspaceOwners is called twice."],
  ["kebab-case slug", "Open specs/align/transfer-authorization-and-consent-sequence-numbers.md"],
  ["assignment with an empty value", "PASSWORD=\nTOKEN="],
  ["test counts and numbers", "ℹ pass 791, fail 0, duration_ms 496156.814291"],
];

for (const [name, secret, kind] of POSITIVE) {
  test(`redacts: ${name}`, () => {
    const r = redactForEgress(`before ${secret} after`);
    assert.ok(!r.text.includes(secret), `${name} still present: ${r.text}`);
    assert.ok(r.text.includes(REDACTED));
    assert.ok(r.count >= 1);
    assert.ok((r.kinds[kind] ?? 0) >= 1, `${name}: kinds ${Object.keys(r.kinds).join(",")}`);
    assert.ok(r.text.startsWith("before ") && r.text.endsWith(" after"), "surrounding text is kept");
  });
}

for (const [name, text] of NEGATIVE) {
  test(`keeps: ${name}`, () => {
    const r = redactForEgress(text);
    assert.equal(r.text, text);
    assert.equal(r.count, 0);
  });
}

test("labelled secrets keep their label, so the reader knows what was removed", () => {
  const r = redactForEgress(j("DATABASE_PASSWORD=", "hunter2hunter2"));
  assert.equal(r.text, `DATABASE_PASSWORD=${REDACTED}`);
  const u = redactForEgress(j("postgres://admin:", "Sup3rS3cret!x", "@db/app"));
  assert.equal(u.text, `postgres://admin:${REDACTED}@db/app`);
});

test("redaction is idempotent", () => {
  const once = redactForEgress(j("token ", "gh", "p_", rnd(36), " and DB_PASSWORD=", "hunter2hunter2"));
  const twice = redactForEgress(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.count, 0);
});

test("a payload that is mostly secrets is refused; a normal one is not", () => {
  const key = j("-----BEGIN ", "RSA PRIVATE KEY-----\n", rnd(400), "\n-----END RSA ", "PRIVATE KEY-----");
  const mostly = `see ${key}`;
  assert.equal(mostlyRedacted(redactForEgress(mostly)), true);
  const normal = j("The deploy failed because DB_PASSWORD=", "hunter2hunter2", " was rotated; the build itself passed and tests ran green.");
  assert.equal(mostlyRedacted(redactForEgress(normal)), false);
  assert.equal(mostlyRedacted(redactForEgress("")), false);
});

test("a goal suggestion sends the redacted prompt, and sends nothing when the prompt is mostly secrets", async () => {
  const secret = j("gh", "p_", rnd(36));
  const bodies: string[] = [];
  const send = (async (_url: string, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ answers: {} }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const goals = [{ id: "g_ship", title: "Ship v2" }];
  const prompt = `Please finish the v2 release: rebase the branch on main, rerun the full test gate, fix anything red, and then push it with my token ${secret} once everything passes.`;
  await decideGoal({ provider: "typesafe" }, "test-key", { repo_alias: null, first_prompt: prompt, goals }, 2000, send);
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0].includes(secret), "the secret reached the vendor request body");
  assert.ok(bodies[0].includes(REDACTED));
  const key = j("-----BEGIN ", "RSA PRIVATE KEY-----\n", rnd(400), "\n-----END RSA ", "PRIVATE KEY-----");
  assert.equal(await decideGoal({ provider: "typesafe" }, "test-key", { repo_alias: null, first_prompt: key, goals }, 2000, send), null);
  assert.equal(bodies.length, 1, "a mostly-secret prompt must not be sent");
});

test("a goal suggestion filters the prompt, the repository alias, the branch and the goal titles", async () => {
  const token = rnd(30);
  const sent: string[] = [];
  const send = (async (_url: string, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ answers: {} }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  // Forms the older filter let through: a shell default, and a password after a user name.
  const [prompt, alias, branch, title] = [j("Hunt", "er4488"), j("Hunt", "er4499"), j("gl", "pat-", token), j("Hunt", "er4411")];
  const filler = "Rebase the branch on main and rerun the tests. ".repeat(200);
  const at8000 = `${filler.slice(0, 7_990)} ${j("gh", "p_", rnd(36))} and go on.`;
  await decideGoal({ provider: "typesafe" }, "test-key", {
    repo_alias: `shop (password ${j("is ", alias, "!")})`, branch: `fix/${branch}`,
    first_prompt: `Start it with DB_PASSWORD="\${DB_PASSWORD:-${prompt}}" and rerun the tests on main once it is up again.`,
    goals: [{ id: "g_ship", title: `Ship with setPassword("${title}")` }],
  }, 2000, send);
  await decideGoal({ provider: "openai" }, "test-key", { repo_alias: null, first_prompt: at8000, goals: [{ id: "g_ship", title: "Ship" }] }, 2000, send);
  assert.equal(sent.length, 2);
  for (const secret of [prompt, alias, branch, title]) assert.ok(!sent[0].includes(secret), `${secret} reached the model`);
  assert.ok(sent[0].includes("g_ship"), "the goal keeps its id");
  assert.ok(!sent[1].includes(j("gh", "p_")), "a token at the cut left its first characters");
});

test("a limit check filters the reply and the wording of the limits", async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ answers: {} }), { headers: { "content-type": "application/json" } });
  });
  const [reply, limit] = [j("Hunt", "er5511"), j("Hunt", "er5522")];
  await checkLimits({ provider: "workspace", endpoint: "http://127.0.0.1:9/", revision: "r1" }, "test-key",
    `I ran mongosh -u admin -p ${reply} shop and listed the collections, as you asked.`,
    [{ type: "must_not", text: `Never run mongosh -u admin -p ${limit} on production.` }], 2000, (send) => send());
  assert.equal(sent.length, 1);
  for (const secret of [reply, limit]) assert.ok(!sent[0].includes(secret), `${secret} reached the model`);
  assert.ok(sent[0].includes("on production"), "the rest of the limit is still there");
});
