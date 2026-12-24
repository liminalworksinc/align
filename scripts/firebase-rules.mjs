#!/usr/bin/env node
// The access rules of the Firebase project behind shared records (docs/v2/FIREBASE.md, firestore.rules).
//   node scripts/firebase-rules.mjs check      runs firestore.rules against the cases below in Google's rules service
//   node scripts/firebase-rules.mjs publish    checks, then publishes the rules and writes the list of people allowed in
// Reads ALIGN_FIREBASE_PROJECT_ID, and for publish ALIGN_FIREBASE_EMAILS. It uses the operator's own `gcloud` sign-in,
// which must be able to change that project. It prints no token and no email address.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [command] = process.argv.slice(2);
const project = (process.env.ALIGN_FIREBASE_PROJECT_ID ?? "").trim();
const emails = (process.env.ALIGN_FIREBASE_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
const stop = (message) => {
  console.error(message);
  process.exit(1);
};
if (!["check", "publish"].includes(command)) stop("Usage: node scripts/firebase-rules.mjs check|publish");
if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) stop("Set ALIGN_FIREBASE_PROJECT_ID to the Firebase project's ID");
if (command === "publish" && !emails.length) stop("Set ALIGN_FIREBASE_EMAILS to the people allowed in, separated by commas");

let token;
try {
  token = execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch {
  stop("gcloud is not signed in. Run: gcloud auth login");
}
async function google(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "x-goog-user-project": project, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${new URL(url).host} answered ${res.status}: ${json.error?.message ?? ""}`), { status: res.status });
  return json;
}
const RULES = "https://firebaserules.googleapis.com/v1";
const source = { files: [{ name: "firestore.rules", content: readFileSync(new URL("../firestore.rules", import.meta.url), "utf8") }] };

// ---- the cases ----
const root = "/databases/(default)/documents";
const auth = (uid, email, over = {}) => ({ uid, token: { sub: uid, email, email_verified: true, firebase: { sign_in_provider: "google.com" }, ...over } });
const ana = auth("ana", "ana@example.test");
const doc = (over = {}) => ({ v: 1, email: "ana@example.test", name: "Ana", snapshot: "{}", ...over });
const list = { function: "get", args: [{ exactValue: `${root}/config/members` }], result: { value: { data: { emails: ["ana@example.test", "bo@example.test"] } } } };
const c = (name, expectation, method, path, who, data, existing) => ({
  name,
  testCase: {
    expectation,
    request: { method, path: `${root}/${path}`, ...(who ? { auth: who } : {}), ...(data ? { resource: { data } } : {}), time: new Date().toISOString() },
    ...(existing ? { resource: { data: existing } } : {}),
    functionMocks: [list],
  },
});
const CASES = [
  c("a member writes their own document", "ALLOW", "create", "people/ana", ana, doc()),
  c("a member updates their own document", "ALLOW", "update", "people/ana", ana, doc({ name: "Ana B" }), doc()),
  c("a member deletes their own document", "ALLOW", "delete", "people/ana", ana, null, doc()),
  c("a member reads another member's document", "ALLOW", "get", "people/bo", ana, null, doc({ email: "bo@example.test" })),
  c("a member lists the documents", "ALLOW", "list", "people/bo", ana, null, doc({ email: "bo@example.test" })),
  c("an email in capitals is the same member", "ALLOW", "get", "people/bo", auth("ana", "Ana@Example.test"), null, doc()),
  c("nobody signed in reads", "DENY", "get", "people/ana", null, null, doc()),
  c("nobody signed in lists", "DENY", "list", "people/ana", null, null, doc()),
  c("a stranger reads", "DENY", "get", "people/ana", auth("eve", "eve@example.test"), null, doc()),
  c("a stranger writes their own document", "DENY", "create", "people/eve", auth("eve", "eve@example.test"), doc({ email: "eve@example.test" })),
  c("an unverified email reads", "DENY", "get", "people/ana", auth("x", "ana@example.test", { email_verified: false }), null, doc()),
  c("a password account with a member's email reads", "DENY", "get", "people/ana", auth("x", "ana@example.test", { firebase: { sign_in_provider: "password" } }), null, doc()),
  c("a member writes another member's document", "DENY", "update", "people/bo", ana, doc(), doc({ email: "bo@example.test" })),
  c("a member deletes another member's document", "DENY", "delete", "people/bo", ana, null, doc({ email: "bo@example.test" })),
  c("a member signs their document as someone else", "DENY", "create", "people/ana", ana, doc({ email: "bo@example.test" })),
  c("a document with an extra field", "DENY", "create", "people/ana", ana, doc({ extra: true })),
  c("a document over the size limit", "DENY", "create", "people/ana", ana, doc({ snapshot: "x".repeat(900_001) })),
  c("a document without its records", "DENY", "create", "people/ana", ana, { v: 1, email: "ana@example.test", name: "Ana" }),
  c("a member reads the list of people", "DENY", "get", "config/members", ana, null, { emails: [] }),
  c("a member adds someone to the list", "DENY", "update", "config/members", ana, { emails: ["eve@example.test"] }, { emails: [] }),
  c("a member writes anywhere else", "DENY", "create", "notes/ana", ana, doc()),
  c("a member writes below their document", "DENY", "create", "people/ana/more/x", ana, doc()),
];

try {
  const checked = await google("POST", `${RULES}/projects/${project}:test`, { source, testSuite: { testCases: CASES.map((x) => x.testCase) } });
  for (const i of checked.issues ?? []) console.log(`${i.severity}  line ${i.sourcePosition?.line}: ${i.description}`);
  const results = checked.testResults ?? [];
  const failed = CASES.filter((x, i) => results[i]?.state !== "SUCCESS");
  for (const [i, x] of CASES.entries()) console.log(`${results[i]?.state === "SUCCESS" ? "PASS" : "FAIL"}  ${x.testCase.expectation === "ALLOW" ? "allowed" : "refused"}: ${x.name}${results[i]?.state === "SUCCESS" ? "" : `  ${(results[i]?.debugMessages ?? []).join(" ").slice(0, 200)}`}`);
  console.log(`firebase-rules: ${CASES.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length || (checked.issues ?? []).some((i) => i.severity === "ERROR")) stop("Nothing was published.");
  if (command === "publish") {
    const { name } = await google("POST", `${RULES}/projects/${project}/rulesets`, { source });
    const release = { name: `projects/${project}/releases/cloud.firestore`, rulesetName: name };
    try {
      await google("PATCH", `${RULES}/${release.name}`, { release });
    } catch (e) {
      if (e.status !== 404) throw e;
      await google("POST", `${RULES}/projects/${project}/releases`, release);
    }
    await google("PATCH", `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/config/members`, {
      fields: { emails: { arrayValue: { values: emails.map((stringValue) => ({ stringValue })) } } },
    });
    console.log(`Published the rules and a list of ${emails.length} people.`);
  }
} catch (e) {
  stop(e.message);
}
