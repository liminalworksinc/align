#!/usr/bin/env node
// The health check and the hosted error log, in process with the real migrations and routes' own wrapper. No server.
// Health: reports the build commit, answers 503 when the database cannot be written, and writes at most once a minute.
// Log: an unexpected error leaves its name, code, route, request id and built lines, and nothing a person sent.
// Usage: node --test scripts/test-health.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";

const ROOT = new URL("../", import.meta.url).href;
const stub = (code) => ({ format: "module", source: code, shortCircuit: true });
const FIXTURES = new Map([
  ["next/server", "export const connection = async () => {};"],
  [`${ROOT}lib/secret.ts`, 'export const secret = () => "health-test-data"; export const signPayload = () => "unused";'],
  // Better Auth is not part of these checks; its tables come from its own migrations in the server suites.
  [`${ROOT}lib/v2/auth.ts`, 'export const migrateAuth = async () => {}; export const getAuth = () => { throw new Error("unused"); }; export const isRecentSignIn = () => false; export const reauthMessage = () => "";'],
  [`${ROOT}lib/v2/init.ts`, "export const ready = async () => {};"],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (FIXTURES.has(specifier)) return { url: `fixture:${specifier}`, shortCircuit: true };
    const base = specifier.startsWith("@/") ? new URL(specifier.slice(2), ROOT)
      : specifier.startsWith(".") && context.parentURL?.startsWith(ROOT) && !context.parentURL.includes("/node_modules/") ? new URL(specifier, context.parentURL) : null;
    if (!base) return nextResolve(specifier, context);
    if (!path.extname(base.pathname)) base.pathname += ".ts";
    return nextResolve(base.href, context);
  },
  load(url, context, nextLoad) {
    const fixture = FIXTURES.get(url.replace(/^fixture:/, ""));
    if (fixture) return stub(fixture);
    if (url.endsWith(".json")) return stub(`export default ${readFileSync(new URL(url), "utf8")};`);
    if (url === `${ROOT}lib/v2/errors.ts`) {
      // Type stripping cannot run constructor parameter properties. Keep the original error classes.
      const source = readFileSync(new URL(url), "utf8").replaceAll("public ", "").replace("super(message ?? code);", "super(message ?? code); Object.assign(this, { status, code, extra });").replace("super(message);", "super(message); Object.assign(this, { status, code });");
      return { format: "module-typescript", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const dir = mkdtempSync(path.join(os.tmpdir(), "align-health-"));
const env = { HOSTED: process.env.HOSTED, ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, ALIGN_BUILD_COMMIT: process.env.ALIGN_BUILD_COMMIT };
process.env.ALIGN_DATA_DIR = dir;
process.env.ALIGN_SCHEMA_MAX = "40";
process.env.HOSTED = "1";
const db = await import("../lib/v2/db.ts");
db.migrate();
const { GET } = await import("../app/api/v2/health/route.ts");
const { route } = await import("../lib/v2/http.ts");
const { safeError } = await import("../lib/v2/error-log.ts");
const { onRequestError } = await import("../instrumentation.ts");

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const realNow = performance.now.bind(performance);
let skew = 0;
performance.now = () => realNow() + skew;
const lines = [];
const realError = console.error;
console.error = (...args) => lines.push(args.map(String).join(" "));
after(() => {
  console.error = realError;
  performance.now = realNow;
  db.openDb().auth.close();
  db.openDb().domain.close();
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});
beforeEach(() => {
  lines.length = 0;
  skew += 120_000; // past anything an earlier test's check remembered
});

const call = async (handler, req = new Request("https://align.test/api/v2/health")) => {
  const res = await handler(req, { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() };
};
/** Commits that reached the write-ahead log or the file, seen from a second connection. */
const watcher = new DatabaseSync(path.join(dir, "v2", "align.sqlite"));
after(() => watcher.close());
const commits = () => watcher.prepare("PRAGMA data_version").get().data_version;
const refuseWrites = (on) => db.openDb().domain.exec(`PRAGMA query_only = ${on ? "ON" : "OFF"}`);

test("health names the build commit, or UNKNOWN for anything that is not one", async () => {
  for (const [value, want] of [[COMMIT, COMMIT], [undefined, "UNKNOWN"], ["", "UNKNOWN"], ["main", "UNKNOWN"], [`${COMMIT}\nx`, "UNKNOWN"]]) {
    if (value === undefined) delete process.env.ALIGN_BUILD_COMMIT; else process.env.ALIGN_BUILD_COMMIT = value;
    const { status, body } = await call(GET);
    assert.equal(status, 200);
    assert.deepEqual([body.ok, body.commit, body.schemaVersion, body.liveStreams], [true, want, 40, 0]);
  }
});

test("a healthy server writes once a minute, however often it is asked, and changes nothing", async () => {
  const before = commits();
  await Promise.all(Array.from({ length: 20 }, () => call(GET)));
  for (let i = 0; i < 20; i++) await call(GET);
  assert.equal(commits(), before + 1, "forty calls, one write");
  skew += 61_000;
  await call(GET);
  assert.equal(commits(), before + 2, "a minute later, one more");
  assert.equal(watcher.prepare("PRAGMA user_version").get().user_version, 40);
  assert.deepEqual(lines, []);
});

test("a database that can be read but not written fails the check at once, says so once, and recovers with it", async () => {
  refuseWrites(true);
  try {
    assert.equal(db.get("PRAGMA user_version").user_version, 40, "reads still answer");
    for (let i = 0; i < 3; i++) {
      const { status, body } = await call(GET);
      assert.equal(status, 503);
      assert.deepEqual([body.ok, body.error, body.schemaVersion], [false, "database_not_writable", 40]);
    }
    const routing = await call(GET, new Request("https://align.test/api/v2/health?for=routing"));
    assert.deepEqual([routing.status, routing.body.ok], [200, true], "the machine keeps serving what can still be read");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^Health check: the database cannot be written \{"error":"Error","code":"ERR_SQLITE_ERROR","sqliteCode":8/);
  } finally {
    refuseWrites(false);
  }
  assert.equal((await call(GET)).status, 200);
  assert.match(lines[1], /can be written again/);
});

test("a write held by someone else is not a failure, and is asked again next time", async () => {
  watcher.exec("BEGIN IMMEDIATE");
  try {
    assert.equal((await call(GET)).status, 200);
  } finally {
    watcher.exec("ROLLBACK");
  }
  watcher.exec("PRAGMA user_version = 40"); // a different connection's own commit does not move its data_version
  const before = commits();
  assert.equal((await call(GET)).status, 200);
  assert.equal(commits(), before + 1);
});

// ---- the hosted error log ----
const MARK = "MARKER-goal-text-jane@example.com-alnd_token";
const KEPT = ["requestId", "method", "route", "error", "code", "sqliteCode", "at", "cause", "commit", "kind"];
const failWith = (make) => call(route(async () => { throw make(); }), new Request(`https://align.test/api/v2/workspaces/${MARK}/goals?q=${MARK}`, { method: "POST", headers: { "fly-request-id": "req-1", cookie: MARK, authorization: MARK } }));
const thrown = (fn) => { try { fn(); } catch (e) { return e; } throw new Error("did not throw"); };

test("hosted, an unexpected error is logged with what finds it and without anything a person sent", async () => {
  process.env.ALIGN_BUILD_COMMIT = COMMIT;
  const scratch = new DatabaseSync(":memory:");
  scratch.exec("CREATE TABLE t (a TEXT PRIMARY KEY)");
  const cases = {
    json: () => thrown(() => JSON.parse(`{"goal": ${MARK}}`)),
    sqlite: () => thrown(() => scratch.exec(`SELECT "${MARK}" FROM "${MARK}"`)),
    type: () => thrown(() => ({})[MARK].x),
    name: () => Object.assign(new Error(MARK), { name: MARK, code: MARK, errcode: MARK }),
    cause: () => new Error(MARK, { cause: Object.assign(new Error(MARK), { code: "ECONNREFUSED" }) }),
    frames: () => new Error(`x\n    at ${MARK} (/app/lib/${MARK}.ts:1:1)\n    at /app/lib/${MARK}.ts:1:1`),
    rewritten: () => { const e = new Error("before"); e.stack = `Error: ${MARK}\n    at f (/app/lib/${MARK}.ts:1:1)`; e.message = "after"; return e; },
    string: () => MARK,
    nothing: () => undefined,
  };
  for (const [name, make] of Object.entries(cases)) {
    lines.length = 0;
    const { status, body } = await failWith(make);
    assert.deepEqual([status, body], [500, { error: "server_error", message: "Server error" }], name);
    assert.equal(lines.length, 1, name);
    for (const part of ["MARKER", "jane", "alnd_", "example.com"]) assert.equal(lines[0].includes(part), false, `${name}: ${lines[0]}`);
    const meta = JSON.parse(lines[0].replace(/^Server error: /, ""));
    assert.deepEqual(Object.keys(meta).filter((k) => !KEPT.includes(k)), [], name);
    assert.deepEqual([meta.requestId, meta.method, meta.route, meta.commit], ["req-1", "POST", "/api/v2/workspaces/:id/goals", COMMIT], name);
  }
});

test("the log line says where the error was thrown and what kind it was", async () => {
  await failWith(() => thrown(() => db.run("INSERT INTO v2_no_such_table VALUES (?)", MARK)));
  const meta = JSON.parse(lines[0].replace(/^Server error: /, ""));
  assert.deepEqual([meta.error, meta.code, typeof meta.sqliteCode], ["Error", "ERR_SQLITE_ERROR", "number"]);
  assert.ok(meta.at.some((l) => /^lib\/v2\/db\.ts:\d+:\d+$/.test(l)), lines[0]);
  const built = Object.assign(new TypeError("x"), { stack: "TypeError: x\n    at async o (/app/.next/server/chunks/[root-of-the-server]__0a1b._.js:12:3456)\n    at /srv/people/jane/secret.js:1:2\n    at node:internal/x:1:2" });
  assert.deepEqual(safeError(built), { error: "TypeError", at: ["app/.next/server/chunks/[root-of-the-server]__0a1b._.js:12:3456", "node:internal/x:1:2"] });
});

test("an error Next.js catches itself is logged the same way, by route pattern, and only when hosted", async () => {
  process.env.NEXT_RUNTIME = "nodejs";
  const request = { path: `/app/w/${MARK}?q=${MARK}`, method: "GET", headers: { cookie: MARK } };
  const context = { routerKind: "App Router", routePath: "/app/w/[ws]", routeType: "render" };
  await onRequestError(new Error(MARK), request, context);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes("MARKER"), false, lines[0]);
  assert.deepEqual([JSON.parse(lines[0].slice(14)).route, JSON.parse(lines[0].slice(14)).kind], ["/app/w/[ws]", "render"]);
  process.env.HOSTED = "0";
  try {
    await onRequestError(new Error(MARK), request, context);
  } finally {
    process.env.HOSTED = "1";
    delete process.env.NEXT_RUNTIME;
  }
  assert.equal(lines.length, 1, "locally Next.js's own output is enough");
});
