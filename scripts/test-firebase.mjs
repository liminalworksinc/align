#!/usr/bin/env node
// Google sign-in and shared records through Firebase (docs/v2/FIREBASE.md), with the server's own code, real migrations
// and Better Auth in this process, against a loopback stand-in for Google's three services. No Google account, project
// or network is used: the stand-in signs its tokens with a key made here, and every person and record is test data.
// firestore.rules itself is checked by `node scripts/firebase-rules.mjs check`, which asks Google's rules service.
// Usage: node --test scripts/test-firebase.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const ts = createRequire(import.meta.url)("typescript");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") return { url: "stub:next-server", shortCircuit: true };
    const ours = context.parentURL?.startsWith("file:") && !context.parentURL.includes("/node_modules/");
    if (ours && (specifier.startsWith("@/") || specifier.startsWith("."))) {
      const url = specifier.startsWith("@/") ? new URL(`../${specifier.slice(2)}`, import.meta.url) : new URL(specifier, context.parentURL);
      if (!path.extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:next-server") return { format: "module", source: "export const connection = async () => {};", shortCircuit: true };
    if (url.includes("/node_modules/")) return nextLoad(url, context);
    if (url.endsWith(".json")) return { format: "module", source: `export default ${readFileSync(new URL(url), "utf8")};`, shortCircuit: true };
    if (/\.m?ts$/.test(url)) {
      const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, verbatimModuleSyntax: false } });
      return { format: "module", source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

for (const k of Object.keys(process.env)) if (/^(ALIGN_|HOSTED$|BETTER_AUTH_|GOOGLE_|GITHUB_)/.test(k)) delete process.env[k];
const dir = mkdtempSync(path.join(os.tmpdir(), "align-firebase-"));
const PROJECT = "align-test-project";

// ---- the stand-in ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// A file: Linux can't open /dev/stdin when Node made it.
const keyFile = path.join(dir, "test-key.pem");
writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
const cert = execFileSync("openssl", ["req", "-x509", "-new", "-key", keyFile, "-subj", "/CN=align-test", "-days", "2"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);
function idToken(who, { claims = {}, header = {}, key = privateKey } = {}) {
  const at = nowS();
  const head = b64({ alg: "RS256", kid: "k1", typ: "JWT", ...header });
  const body = b64({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: who.uid, user_id: who.uid, iat: at, exp: at + 3600, auth_time: at,
    email: who.email, email_verified: true, name: who.name, firebase: { sign_in_provider: "google.com", identities: {} }, ...claims,
  });
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key).toString("base64url");
  return `${head}.${body}.${sig}`;
}
const google = { docs: new Map(), refresh: new Map(), down: false, writes: 0, keyReads: 0 };
const answer = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const DOCS = `/v1/projects/${PROJECT}/databases/(default)/documents`;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let raw = "";
  for await (const c of req) raw += c;
  if (url.pathname.endsWith("securetoken@system.gserviceaccount.com")) {
    google.keyReads++;
    return answer(res, 200, { k1: cert }, { "cache-control": "public, max-age=3600" });
  }
  if (google.down) return answer(res, 503, { error: "down" });
  if (url.pathname === "/v1/token") {
    const who = google.refresh.get(new URLSearchParams(raw).get("refresh_token"));
    if (!who || url.searchParams.get("key") !== "test-web-key") return answer(res, 400, { error: { message: "TOKEN_EXPIRED" } });
    return answer(res, 200, { id_token: idToken(who), refresh_token: who.refresh, user_id: who.uid, expires_in: "3600" });
  }
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return answer(res, 401, {});
  const uid = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
  const doc = decodeURIComponent(url.pathname).slice(DOCS.length + 1);
  if (req.method === "GET" && doc === "people") return answer(res, 200, google.docs.size ? { documents: [...google.docs.values()] } : {});
  if (doc !== `people/${uid}`) return answer(res, 403, {});
  google.writes++;
  if (req.method === "DELETE") google.docs.delete(uid);
  else google.docs.set(uid, { name: `projects/${PROJECT}/databases/(default)/documents/people/${uid}`, updateTime: new Date().toISOString(), fields: JSON.parse(raw).fields });
  return answer(res, 200, google.docs.get(uid) ?? {});
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const ORIGIN = "http://127.0.0.1:3781";
const FIREBASE = { ALIGN_FIREBASE_PROJECT_ID: PROJECT, ALIGN_FIREBASE_API_KEY: "test-web-key", ALIGN_FIREBASE_EMAILS: "ana@example.test, Bo@example.test,cy@example.test,di@example.test" };
Object.assign(process.env, { ALIGN_DATA_DIR: dir, ALIGN_TEST_IDP: "1", PORT: "3781", ALIGN_TEST_FIREBASE_URL: `http://127.0.0.1:${server.address().port}`, ...FIREBASE });

const db = await import("../lib/v2/db.ts");
const { ready } = await import("../lib/v2/init.ts");
const config = await import("../lib/v2/config.ts");
const auth = await import("../lib/v2/auth.ts");
const fb = await import("../lib/v2/firebase.ts");
const share = await import("../lib/v2/firebase-share.ts");
const authRoute = await import("../app/api/v2/auth/[...all]/route.ts");
const shareRoute = await import("../app/api/v2/firebase-share/route.ts");
const account = await import("../lib/v2/account.ts");
const goals = await import("../lib/v2/goals.ts");
const ws = await import("../lib/v2/workspaces.ts");

before(ready);
after(() => {
  server.close();
  globalThis.__alignV2Db?.domain.close();
  globalThis.__alignV2Db?.auth.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const googlePerson = (email, name) => {
  const who = { uid: `uid${++n}`, email, name, refresh: `refresh-token-${n}` };
  google.refresh.set(who.refresh, who);
  return who;
};
const headers = (cookie) => ({ host: "127.0.0.1:3781", origin: ORIGIN, "content-type": "application/json", ...(cookie ? { cookie } : {}) });
async function call(mod, method, url, body, cookie) {
  const res = await mod[method](new Request(`${ORIGIN}${url}`, { method, headers: headers(cookie), body: method === "GET" ? undefined : JSON.stringify(body) }), { params: Promise.resolve({}) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}
const signIn = (who, opts) => call(authRoute, "POST", "/api/v2/auth/sign-in/firebase", { idToken: idToken(who, opts), refreshToken: who.refresh });
const link = (who, cookie, opts) => call(authRoute, "POST", "/api/v2/auth/link-firebase", { idToken: idToken(who, opts), refreshToken: who.refresh }, cookie);
const view = (cookie) => call(shareRoute, "GET", "/api/v2/firebase-share", null, cookie);
const put = (cookie, workspace_id, shared) => call(shareRoute, "PUT", "/api/v2/firebase-share", { workspace_id, shared }, cookie);
const userOf = (email) => db.get("SELECT id, name, email, emailVerified FROM ba_user WHERE email = ?", email);
const webOf = (u) => ({ kind: "web", user: { id: u.id, name: u.name, email: u.email }, emailVerified: true, signedInAt: new Date() });
const copyOf = (who) => JSON.parse(google.docs.get(who.uid).fields.snapshot.stringValue);
const forgetReads = () => {
  globalThis.__alignFirebaseShare.read = null;
};

test("the settings: all three or none, checked at a hosted start and warned about on this machine", () => {
  const hosted = (e) => config.v2Problems({ HOSTED: "1", ALIGN_HOSTS: "a.test", ALIGN_PUBLIC_ORIGIN: "https://a.test", BETTER_AUTH_SECRET: "x".repeat(32), ...e });
  assert.deepEqual(hosted(FIREBASE), [], "Firebase alone is a way to sign in");
  assert.match(hosted({ ...FIREBASE, ALIGN_FIREBASE_EMAILS: "" }).join(), /missing ALIGN_FIREBASE_EMAILS/);
  assert.match(hosted({ ...FIREBASE, ALIGN_FIREBASE_EMAILS: "anyone" }).join(), /must be email addresses/);
  assert.match(hosted({ ...FIREBASE, ALIGN_FIREBASE_PROJECT_ID: "../other" }).join(), /must be a Firebase project ID/);
  assert.match(hosted({ ...FIREBASE, ALIGN_TEST_FIREBASE_URL: "http://127.0.0.1:1" }).join(), /ALIGN_TEST_FIREBASE_URL is not allowed when hosted/);
  assert.equal(config.firebase({}), null);
  assert.equal(config.firebase({ ...FIREBASE, ALIGN_FIREBASE_EMAILS: "anyone" }), null);
  assert.match(config.v2Warnings({ ALIGN_FIREBASE_PROJECT_ID: PROJECT }).join(), /Firebase is off/);
  const real = config.firebase({ ...FIREBASE, ALIGN_TEST_FIREBASE_URL: "http://127.0.0.1:1" });
  assert.match(real.keysUrl, /^https:\/\/www\.googleapis\.com\//, "the stand-in needs the test switch too");
  assert.match(config.firebase({ ...FIREBASE, ALIGN_TEST_IDP: "1", ALIGN_TEST_FIREBASE_URL: "http://example.test" }).tokenUrl, /^https:\/\/securetoken\.googleapis\.com\//);
});

test("an ID token is accepted only when Google signed it for this project, for a listed person, and it is current", async () => {
  const s = config.firebase();
  const ana = { uid: "u-verify", email: "Ana@Example.test", name: "Ana" };
  assert.deepEqual((({ uid, email, name }) => ({ uid, email, name }))(await fb.verifyIdToken(s, idToken(ana))), { uid: "u-verify", email: "ana@example.test", name: "Ana" });
  const bad = {
    "bad signature": { key: otherKey },
    "unknown signing key": { header: { kid: "k2" } },
    "unexpected header": { header: { alg: "HS256" } },
    "another project's token": { claims: { aud: "other-project" } },
    expired: { claims: { exp: nowS() - 1 } },
    "issued in the future": { claims: { iat: nowS() + 600 } },
    "not a Google sign-in": { claims: { firebase: { sign_in_provider: "password" } } },
    "unexpected claims": { claims: { email_verified: false } },
    "email not allowed": { claims: { email: "stranger@example.test" } },
  };
  for (const [why, opts] of Object.entries(bad)) await assert.rejects(fb.verifyIdToken(s, idToken(ana, opts)), (e) => e instanceof fb.FirebaseTokenError && e.message === why, why);
  await assert.rejects(fb.verifyIdToken(s, idToken(ana, { claims: { iss: "https://securetoken.google.com/other-project" } })), /another project/);
  await assert.rejects(fb.verifyIdToken(s, idToken(ana, { claims: { sub: "" } })), /unexpected claims/);
  await assert.rejects(fb.verifyIdToken(s, `${b64({ alg: "none" })}.${idToken(ana).split(".")[1]}.`), /unexpected header/);
  await assert.rejects(fb.verifyIdToken(s, "x.y"), /not a token/);
  assert.equal(google.keyReads, 1, "the signing keys are kept as long as Google says");
});

const ana = googlePerson("ana@example.test", "Ana Fixture");
const bo = googlePerson("bo@example.test", "Bo Fixture");
let anaCookie, boCookie, anaWs, boWs;

test("signing in makes one account, signs the same one in again, and keeps the refresh token encrypted", async () => {
  const first = await signIn(ana);
  assert.equal(first.status, 200, first.text);
  assert.match(first.cookie, /align_v2\.session_token=/);
  anaCookie = first.cookie;
  const u = userOf("ana@example.test");
  assert.deepEqual([u.name, u.emailVerified], ["Ana Fixture", 1]);
  assert.equal((await signIn(ana)).status, 200);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM ba_user").n, 1);
  const row = db.get("SELECT * FROM ba_account WHERE providerId = 'firebase'");
  assert.ok(row.refreshToken && !JSON.stringify(row).includes(ana.refresh), "no readable refresh token in the row");
  assert.equal((await fb.firebaseAccount(u.id, await auth.getAuth().$context)).refreshToken, ana.refresh);
  const list = await call(authRoute, "GET", "/api/v2/auth/list-accounts", null, anaCookie);
  assert.ok(!/refresh|token/i.test(list.text), list.text);
});

test("a stranger, an old sign-in and a forged token get no session and no account", async () => {
  const before = db.get("SELECT COUNT(*) AS n FROM ba_user").n;
  const stranger = googlePerson("stranger@example.test", "Stranger");
  for (const r of [await signIn(stranger), await signIn(bo, { key: otherKey }), await signIn(bo, { claims: { auth_time: nowS() - 3600 } })]) {
    assert.equal(r.status, 403, r.text);
    assert.equal(r.cookie, "");
  }
  assert.match((await signIn(stranger)).json.message, /^stranger@example\.test can't sign in here\./, "a genuine sign-in is told which account was refused");
  assert.doesNotMatch((await signIn(bo, { key: otherKey, claims: { email: "stranger@example.test" } })).text, /stranger/, "a forged one is not");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM ba_user").n, before);
});

test("an account that only has the same email is not taken over; its owner links Google, once", async () => {
  const cy = googlePerson("cy@example.test", "Cy Google");
  const made = await call(authRoute, "POST", "/api/v2/auth/sign-up/email", { name: "Cy Local", email: "cy@example.test", password: "password-123456" });
  assert.equal(made.status, 200, made.text);
  const refused = await signIn(cy);
  assert.deepEqual([refused.status, refused.json.code, refused.cookie], [409, "account_not_linked", ""]);
  assert.equal((await link(cy, "")).status, 401);
  assert.deepEqual((({ status, json }) => [status, json.code])(await link(ana, made.cookie)), [409, "already_linked"], "Ana's Google account stays Ana's");
  assert.equal((await link(cy, made.cookie)).status, 200);
  assert.equal((await link(cy, made.cookie)).status, 200, "again: the same link, renewed");
  assert.deepEqual((({ status, json }) => [status, json.code])(await link(bo, made.cookie)), [409, "already_linked"], "one Google account for each person");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM v2_audit WHERE action = 'account.google_linked'").n, 1);
  const back = await signIn(cy);
  assert.equal((await call(authRoute, "GET", "/api/v2/auth/get-session", null, back.cookie)).json.user.name, "Cy Local");
  db.run("UPDATE ba_session SET createdAt = ? WHERE userId = ?", new Date(Date.now() - 3_600_000).toISOString(), userOf("cy@example.test").id);
  assert.deepEqual((({ status, json }) => [status, json.code])(await link(cy, made.cookie)), [403, "reauth_required"]);
});

test("nothing is sent until a workspace is turned on, then only the person's own open records are", async () => {
  boCookie = (await signIn(bo)).cookie;
  const [a, b] = [userOf("ana@example.test"), userOf("bo@example.test")];
  anaWs = (await ws.createWorkspace(new Request(ORIGIN), webOf(a), "Ana's work", null)).id;
  const quiet = (await ws.createWorkspace(new Request(ORIGIN), webOf(a), "Quiet work", null)).id;
  boWs = (await ws.createWorkspace(new Request(ORIGIN), webOf(b), "Bo's work", null)).id;
  await ws.acceptInvite((await ws.createInvite(ws.memberPrincipal(anaWs, a.id), b.email, "member")).token, b, true);
  const goal = (w, who, title, visibility) => goals.createGoal(ws.memberPrincipal(w, who.id), { title, visibility, level: "team", measures: [{ text: "Tests pass", target: "all" }] });
  await goal(anaWs, a, "Open goal", "workspace");
  const secretGoal = await goal(anaWs, a, "Private goal", "private");
  await goal(anaWs, b, "Bo's goal in Ana's workspace", "workspace");
  await goal(quiet, a, "Goal in the quiet workspace", "workspace");
  const at = new Date().toISOString();
  const session = (key, user, title, goalId, when = at) =>
    db.run("INSERT INTO v2_sessions (ws_id, session_key, user_id, harness, repo_key, repo_alias, title, started_at, state, governing_goal_id, created_at, updated_at) VALUES (?, ?, ?, 'codex', 'hashed-repo-key', 'align', ?, ?, 'shared', ?, ?, ?)", anaWs, key, user, title, when, goalId, when, when);
  session("session-key-1", a.id, "Fix the build", secretGoal.id);
  session("session-key-2", b.id, "Bo's session", null);
  session("session-key-3", a.id, "An old session", null, new Date(Date.now() - 40 * 86_400_000).toISOString());
  await share.send(a.id);
  assert.equal(google.docs.size, 0, "nothing chosen, nothing stored");

  const on = await put(anaCookie, anaWs, true);
  assert.equal(on.status, 200, on.text);
  const stored = JSON.stringify([...google.docs.values()]);
  const copy = copyOf(ana);
  assert.deepEqual(copy.workspaces.map((w) => w.name), ["Ana's work"]);
  assert.deepEqual(copy.workspaces[0].goals.map((x) => [x.title, x.measures]), [["Open goal", [{ text: "Tests pass", target: "all" }]]]);
  assert.deepEqual(copy.workspaces[0].sessions.map((x) => [x.title, x.goal]), [["Fix the build", null]]);
  for (const hidden of ["Private goal", "Bo's", "quiet", "An old session", "hashed-repo-key", "session-key"]) assert.ok(!stored.includes(hidden), hidden);
});

test("both people read both copies; a workspace is shared only by its own members, signed in and on this site", async () => {
  assert.equal((await put(boCookie, boWs, true)).status, 200);
  forgetReads();
  const seen = (await view(boCookie)).json;
  assert.deepEqual(seen.people.map((p) => [p.name, p.me, p.copy.workspaces.map((w) => w.name)]), [["Bo Fixture", true, ["Bo's work"]], ["Ana Fixture", false, ["Ana's work"]]]);
  assert.deepEqual(seen.workspaces.map((w) => [w.name, w.shared]), [["Ana's work", false], ["Bo's work", true]]);
  assert.equal((await put(anaCookie, boWs, true)).status, 404, "not a member");
  assert.equal((await view("")).status, 401);
  const cross = await shareRoute.PUT(new Request(`${ORIGIN}/api/v2/firebase-share`, { method: "PUT", headers: { ...headers(anaCookie), origin: "https://evil.test" }, body: JSON.stringify({ workspace_id: anaWs, shared: false }) }), { params: Promise.resolve({}) });
  assert.equal(cross.status, 403);
});

test("a change is sent once, an unchanged copy is not sent again, and a goal made private leaves the copy", async () => {
  const a = userOf("ana@example.test");
  const writes = google.writes;
  await share.send(a.id);
  assert.equal(google.writes, writes);
  share.startFirebaseShare();
  await new Promise((r) => setTimeout(r, 50));
  const dirty = globalThis.__alignFirebaseShare.dirty;
  dirty.clear();
  await goals.createGoal(ws.memberPrincipal(anaWs, a.id), { title: "Second goal", visibility: "workspace", level: "team", measures: [] });
  assert.deepEqual([...dirty], [a.id], "a committed write marks only the workspace's sharers");
  await share.send(a.id);
  assert.deepEqual(copyOf(ana).workspaces[0].goals.map((x) => x.title), ["Open goal", "Second goal"]);
  db.run("UPDATE v2_goals SET visibility = 'private' WHERE title = 'Second goal'");
  await share.send(a.id);
  assert.deepEqual(copyOf(ana).workspaces[0].goals.map((x) => x.title), ["Open goal"]);
  clearInterval(globalThis.__alignFirebaseShare.timer);
});

test("a failed send is said on the page and tried again; an ended Google sign-in asks for a new one", async () => {
  const a = userOf("ana@example.test");
  const rt = globalThis.__alignFirebaseShare;
  google.down = true;
  db.run("UPDATE ba_user SET name = 'Ana Renamed' WHERE id = ?", a.id);
  await share.send(a.id);
  assert.ok(rt.dirty.has(a.id));
  forgetReads();
  assert.match((await view(anaCookie)).json.problem, /try again in a minute/);
  google.down = false;
  forgetReads();
  const back = (await view(anaCookie)).json;
  assert.deepEqual([back.problem, back.people[0].name], [null, "Ana Renamed"]);
  google.refresh.delete(ana.refresh);
  rt.tokens.clear();
  forgetReads();
  assert.match((await view(anaCookie)).json.problem, /Continue with Google again/);
  google.refresh.set("refresh-token-new", Object.assign(ana, { refresh: "refresh-token-new" }));
  assert.equal((await link(ana, anaCookie)).status, 200);
  assert.equal((await view(anaCookie)).json.problem, null);
});

test("a copy that can't be read is shown as unreadable, and never breaks the page", async () => {
  google.docs.get(bo.uid).fields.snapshot.stringValue = '{"workspaces":[{"id":1}]}';
  forgetReads();
  assert.deepEqual((await view(anaCookie)).json.people.map((p) => [p.name, p.copy === null]), [["Ana Renamed", false], ["Bo Fixture", true]]);
});

test("turning the last workspace off deletes the copy, and so does leaving the workspace", async () => {
  assert.equal((await put(boCookie, boWs, false)).status, 200);
  assert.ok(!google.docs.has(bo.uid));
  assert.equal((await put(boCookie, anaWs, true)).status, 200);
  assert.ok(google.docs.has(bo.uid));
  const b = userOf("bo@example.test");
  await ws.removeMember(ws.memberPrincipal(anaWs, b.id), b.id);
  await share.send(b.id);
  assert.ok(!google.docs.has(bo.uid));
});

test("deleting an account deletes its copy first, and stops when it can't", async () => {
  const di = googlePerson("di@example.test", "Di Fixture");
  const { cookie } = await signIn(di);
  const d = userOf("di@example.test");
  const w = (await ws.createWorkspace(new Request(ORIGIN), webOf(d), "Di's work", null)).id;
  assert.equal((await put(cookie, w, true)).status, 200);
  google.down = true;
  await assert.rejects(account.deleteAccount(webOf(d), d.email), (e) => e.status === 503);
  assert.ok(userOf("di@example.test"));
  google.down = false;
  await account.deleteAccount(webOf(d), d.email);
  assert.ok(!google.docs.has(di.uid) && !userOf("di@example.test"));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM ba_firebase_share WHERE userId = ?", d.id).n, 0);
});

test("with the settings unset, nothing is offered or served", async () => {
  for (const k of Object.keys(FIREBASE)) delete process.env[k];
  delete globalThis.__alignV2Auth;
  try {
    assert.equal((await view(anaCookie)).status, 404);
    assert.equal((await signIn(ana)).status, 404);
  } finally {
    Object.assign(process.env, FIREBASE);
    delete globalThis.__alignV2Auth;
  }
});
