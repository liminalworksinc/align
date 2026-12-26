#!/usr/bin/env node
// Optional workspace launch policies (migration 46, validation, authorization, sync delivery, and offline hot snapshot).
// Runs against real migrations, domain modules, route handlers, and packages/align-agent sync without a Next build.
// Run: node --test scripts/test-launch-policy.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MIGRATIONS } from "../lib/v2/migrations/index.mts";

// Resolve @/ paths, extensionless TS imports, and minimal next/server + auth stubs for route handler tests.
const mockSession = { current: null };
globalThis.__launchPolicyTestSession = mockSession;

const fixtures = new Map([
  [new URL("../lib/secret.ts", import.meta.url).href, 'export const secret = () => "launch-policy-test-secret"; export const signPayload = () => { throw new Error("unused"); };'],
  [new URL("../lib/v2/captcha.ts", import.meta.url).href, 'export const requireCaptcha = () => { throw new Error("unused"); };'],
  [
    new URL("../lib/v2/auth.ts", import.meta.url).href,
    `export const RECENT_SIGN_IN_MS = 15 * 60 * 1000;
     export async function migrateAuth() {}
     export function isRecentSignIn(signedInAt, now = Date.now()) {
       const t = new Date(signedInAt).getTime();
       return Number.isFinite(t) && now - t <= RECENT_SIGN_IN_MS;
     }
     export const reauthMessage = (what) => \`Sign in again to \${what}. This needs a sign-in from the last 15 minutes.\`;
     export function getAuth() {
       return {
         api: {
           async getSession({ headers }) {
             const cookie = headers.get("cookie") || "";
             const m = /session=([^;]+)/.exec(cookie);
             if (!m) return null;
             return globalThis.__launchPolicyTestSession.current?.(m[1]) ?? null;
           },
         },
       };
     }`,
  ],
  [
    "next/server",
    `export async function connection() {}`,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") return { url: "next/server", shortCircuit: true };
    if (/^next\/[a-z-]+$/.test(specifier)) return nextResolve(`${specifier}.js`, context);
    if (specifier.startsWith("@/")) {
      const target = new URL(`../${specifier.slice(2)}`, import.meta.url);
      if (!path.extname(target.pathname)) target.pathname += ".ts";
      return nextResolve(target.href, context);
    }
    if (specifier.startsWith(".") && ["../lib/", "../app/"].some((dir) => context.parentURL?.startsWith(new URL(dir, import.meta.url).href))) {
      const url = new URL(specifier, context.parentURL);
      if (!path.extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (fixtures.has(url)) return { format: "module", source: fixtures.get(url), shortCircuit: true };
    if (url.endsWith(".json")) return { format: "module", source: `export default ${readFileSync(new URL(url), "utf8")};`, shortCircuit: true };
    if (url === new URL("../lib/v2/errors.ts", import.meta.url).href) {
      const source = readFileSync(new URL(url), "utf8")
        .replaceAll("public ", "")
        .replace("super(message ?? code);", "super(message ?? code); Object.assign(this, { status, code, extra });")
        .replace("super(message);", "super(message); Object.assign(this, { status, code });");
      return { format: "module-typescript", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const db = await import("../lib/v2/db.ts");
const { SCHEMA_VERSION, STABLE_SCHEMA_VERSION } = await import("../lib/v2/core.mts");
const LP = await import("../lib/v2/launch-policy.ts");
const { goalsFeed } = await import("../lib/v2/goals.ts");
const { recordPage, recordTeller } = await import("../lib/v2/record.ts");
const { memberPrincipal, workspacesFor } = await import("../lib/v2/workspaces.ts");
const launchPolicyRoute = await import("../app/api/v2/workspaces/[ws]/launch-policy/route.ts");
const { openCtx } = await import("../packages/align-agent/src/context.ts");
const { saveCredentials } = await import("../packages/align-agent/src/api.ts");
const { catchUpOtherBuilds, readWorkspaceLaunchPolicy, writeWorkspaceLaunchPolicies } = await import("../packages/align-agent/src/hot.ts");
const { readWorkspaceLaunchPolicySnapshot } = await import("../packages/align-agent/src/supervision/engine/recipes.ts");
const { cmdDoctor } = await import("../packages/align-agent/src/commands/auth.ts");
const { resolvePaths } = await import("../packages/align-agent/src/paths.ts");
const { layout } = await import("../packages/align-agent/src/shared/layout.ts");
const { syncOnce } = await import("../packages/align-agent/src/sync.ts");

const WS = "ws_launchpol1";
const WS2 = "ws_launchpol2";
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function closeDb() {
  const opened = globalThis.__alignV2Db;
  if (!opened) return;
  opened.domain.close();
  opened.auth.close();
  delete globalThis.__alignV2Db;
  delete globalThis.__alignV2Init;
}

async function withWorld(fn, { schemaMax = SCHEMA_VERSION } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "align-launch-policy-"));
  const prevEnv = {
    HOSTED: process.env.HOSTED,
    ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR,
    ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX,
  };
  process.env.HOSTED = "";
  process.env.ALIGN_DATA_DIR = dir;
  process.env.ALIGN_SCHEMA_MAX = String(schemaMax);
  closeDb();
  const sessions = new Map();
  mockSession.current = (token) => sessions.get(token) ?? null;

  try {
    db.exec(
      `CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT, emailVerified INTEGER DEFAULT 1);
       CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);
       CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT);`,
    );
    db.migrate();

    const now = new Date().toISOString();
    const users = [
      ["olga", "Olga Owner", "olga@example.test"],
      ["milo", "Milo Member", "milo@example.test"],
      ["vic", "Vic Viewer", "vic@example.test"],
      ["zoe", "Zoe Outsider", "zoe@example.test"],
    ];
    for (const [id, name, email] of users) {
      db.run("INSERT INTO ba_user (id, name, email, emailVerified) VALUES (?, ?, ?, 1)", id, name, email);
    }
    db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES (?, 'Launch Policy WS', 'olga', ?)", WS, now);
    db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES (?, 'Second WS', 'zoe', ?)", WS2, now);
    db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, 'olga', 'owner', ?)", WS, now);
    db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, 'milo', 'member', ?)", WS, now);
    db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, 'vic', 'viewer', ?)", WS, now);
    db.run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, 'zoe', 'owner', ?)", WS2, now);

    const setSession = (token, userId, ageMs = 0) => {
      sessions.set(token, {
        user: { id: userId },
        session: { createdAt: new Date(Date.now() - ageMs).toISOString() },
      });
    };
    setSession("owner_fresh", "olga", 10_000);
    setSession("owner_stale", "olga", 16 * 60 * 1000);
    setSession("member_fresh", "milo", 10_000);
    setSession("viewer_fresh", "vic", 10_000);
    setSession("outsider_fresh", "zoe", 10_000);

    const addDevice = (deviceId, userId, rawToken, wsGrants) => {
      const exp = new Date(Date.now() + 3600_000).toISOString();
      db.run(
        "INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES (?, ?, 'Laptop', 'test-key', ?)",
        deviceId,
        userId,
        now,
      );
      db.run(
        "INSERT INTO v2_device_tokens (token_hash, device_id, kind, created_at, expires_at) VALUES (?, ?, 'access', ?, ?)",
        sha256(rawToken),
        deviceId,
        now,
        exp,
      );
      for (const w of wsGrants) {
        db.run("INSERT INTO v2_device_grants (ws_id, device_id) VALUES (?, ?)", w, deviceId);
      }
      return rawToken;
    };

    const ownerDevToken = addDevice("dv_owner", "olga", "alnd_owner_granted_token_0001", [WS]);
    const memberDevToken = addDevice("dv_member", "milo", "alnd_member_granted_token_0002", [WS]);
    const ungrantedDevToken = addDevice("dv_nogrant", "milo", "alnd_member_no_grant_token_0003", []);

    const callRoute = async (method, wsId, { cookie, bearer, body, headers = {} } = {}) => {
      const h = new Headers({ host: "127.0.0.1:3600", ...headers });
      if (cookie) h.set("cookie", `session=${cookie}`);
      if (bearer) h.set("authorization", `Bearer ${bearer}`);
      if (body !== undefined && !h.has("content-type")) h.set("content-type", "application/json");
      const req = new Request(`http://127.0.0.1:3600/api/v2/workspaces/${wsId}/launch-policy`, {
        method,
        headers: h,
        body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      });
      const handler = method === "GET" ? launchPolicyRoute.GET : launchPolicyRoute.PUT;
      const res = await handler(req, { params: Promise.resolve({ ws: wsId }) });
      const json = await res.json().catch(() => null);
      return { status: res.status, json, headers: res.headers };
    };

    await fn({ dir, callRoute, ownerDevToken, memberDevToken, ungrantedDevToken, setSession });
  } finally {
    mockSession.current = null;
    closeDb();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("migration 46: fresh migrate reaches 46, STABLE_SCHEMA_VERSION stays 36, and 45 -> 46 keeps existing rows with NULL launch_policy_json", () => {
  assert.equal(SCHEMA_VERSION, 46);
  assert.equal(STABLE_SCHEMA_VERSION, 36);
  assert.equal(MIGRATIONS.length, 46);

  const dir = mkdtempSync(path.join(tmpdir(), "align-m46-upgrade-"));
  const prev = { HOSTED: process.env.HOSTED, ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX };
  process.env.HOSTED = "";
  process.env.ALIGN_DATA_DIR = dir;
  closeDb();
  try {
    process.env.ALIGN_SCHEMA_MAX = "45";
    db.exec(
      `CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT, emailVerified INTEGER DEFAULT 1);
       CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);
       CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT);`,
    );
    db.migrate();
    assert.equal(db.get("PRAGMA user_version").user_version, 45);
    db.run("INSERT INTO ba_user (id, name, email) VALUES ('u1', 'Owner', 'u1@example.test')");
    db.run("INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws_old', 'Existing', 'u1', '2026-01-01T00:00:00Z')");
    closeDb();

    process.env.ALIGN_SCHEMA_MAX = "46";
    db.migrate();
    const d = db.openDb().domain;
    assert.equal(d.prepare("PRAGMA user_version").get().user_version, 46);
    assert.deepEqual(
      d.prepare("PRAGMA integrity_check").all().map((r) => ({ ...r })),
      [{ integrity_check: "ok" }],
    );
    assert.deepEqual(d.prepare("PRAGMA foreign_key_check").all(), []);
    const row = d.prepare("SELECT id, name, launch_policy_json FROM v2_workspaces WHERE id = 'ws_old'").get();
    assert.deepEqual({ ...row }, { id: "ws_old", name: "Existing", launch_policy_json: null });
  } finally {
    closeDb();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema <= 45 graceful fallback: GET returns defaults with available=false, PUT returns 503, and goalsFeed omits launch_policy", async () => {
  for (const max of [36, 45]) {
    await withWorld(
      async ({ callRoute, memberDevToken }) => {
        assert.equal(db.get("PRAGMA user_version").user_version, max);
        assert.equal(LP.hasLaunchPolicySchema(), false);
        assert.equal(LP.storedLaunchPolicy(WS), null);

        const getOwner = await callRoute("GET", WS, { cookie: "owner_fresh" });
        assert.equal(getOwner.status, 200);
        assert.deepEqual(getOwner.json, {
          ...LP.defaultLaunchPolicy(),
          available: false,
        });

        const getDev = await callRoute("GET", WS, { bearer: memberDevToken });
        assert.equal(getDev.status, 200);
        assert.equal(getDev.json.available, false);

        const putOwner = await callRoute("PUT", WS, {
          cookie: "owner_fresh",
          body: { allow_cloud_sessions: "block" },
        });
        assert.equal(putOwner.status, 503);
        assert.equal(putOwner.json.error, "launch_policy_schema_unavailable");

        const putMember = await callRoute("PUT", WS, {
          cookie: "member_fresh",
          body: { allow_cloud_sessions: "block" },
        });
        assert.equal(putMember.status, 403);
        assert.equal(putMember.json.error, "owner_only");

        const feed = goalsFeed(memberPrincipal(WS, "milo"), true);
        assert.equal(Object.hasOwn(feed, "launch_policy"), false);
      },
      { schemaMax: max },
    );
  }
});

test("authorization: member/viewer/granted device GET succeeds; only owner with fresh 15-min web sign-in may PUT", async () => {
  await withWorld(async ({ callRoute, ownerDevToken, memberDevToken, ungrantedDevToken }) => {
    // Unauthenticated rejected
    assert.equal((await callRoute("GET", WS)).status, 401);
    assert.equal((await callRoute("PUT", WS, { body: { allow_cloud_sessions: "block" } })).status, 401);

    // Non-member & ungranted device get 404 (never leak workspace existence)
    assert.equal((await callRoute("GET", WS, { cookie: "outsider_fresh" })).status, 404);
    assert.equal((await callRoute("GET", WS, { bearer: ungrantedDevToken })).status, 404);
    assert.equal((await callRoute("PUT", WS, { cookie: "outsider_fresh", body: {} })).status, 404);

    // Owner, member, viewer, and granted device can GET
    for (const opts of [{ cookie: "owner_fresh" }, { cookie: "member_fresh" }, { cookie: "viewer_fresh" }, { bearer: ownerDevToken }, { bearer: memberDevToken }]) {
      const r = await callRoute("GET", WS, opts);
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { ...LP.defaultLaunchPolicy(), available: true });
    }

    // Device route protections on GET: browser Origin or Cookie alongside Bearer refused
    const devWithOrigin = await callRoute("GET", WS, { bearer: memberDevToken, headers: { origin: "http://127.0.0.1:3600" } });
    assert.equal(devWithOrigin.status, 403);
    assert.equal(devWithOrigin.json.error, "browser_not_allowed");

    // Member & viewer cannot PUT
    const memberPut = await callRoute("PUT", WS, { cookie: "member_fresh", body: { allow_cloud_sessions: "block" } });
    assert.equal(memberPut.status, 403);
    assert.equal(memberPut.json.error, "owner_only");

    const viewerPut = await callRoute("PUT", WS, { cookie: "viewer_fresh", body: { allow_cloud_sessions: "block" } });
    assert.equal(viewerPut.status, 403);
    assert.equal(viewerPut.json.error, "read_only");

    // Device token (even owner's!) and MCP OAuth token can NEVER PUT
    const devPut = await callRoute("PUT", WS, { bearer: ownerDevToken, body: { allow_cloud_sessions: "block" } });
    assert.equal(devPut.status, 403);
    assert.equal(devPut.json.error, "bearer_not_allowed");

    const mcpPut = await callRoute("PUT", WS, { bearer: "alm_fake_mcp_oauth_token", body: { allow_cloud_sessions: "block" } });
    assert.equal(mcpPut.status, 403);
    assert.equal(mcpPut.json.error, "bearer_not_allowed");

    // Cross-site PUT refused
    const crossSite = await callRoute("PUT", WS, {
      cookie: "owner_fresh",
      headers: { origin: "https://evil.example" },
      body: { allow_cloud_sessions: "block" },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json.error, "cross_site");

    // Stale owner sign-in (> 15 min) rejected with 403 reauth_required, nothing saved or audited
    const stalePut = await callRoute("PUT", WS, { cookie: "owner_stale", body: { allow_cloud_sessions: "block" } });
    assert.equal(stalePut.status, 403);
    assert.equal(stalePut.json.error, "reauth_required");
    assert.equal(LP.storedLaunchPolicy(WS), null);
    assert.equal(db.all("SELECT * FROM v2_audit WHERE action = 'workspace.launch_policy_updated'").length, 0);

    // Fresh owner sign-in succeeds, persists, sets updated_at & updated_by, and records audit event
    const okPut = await callRoute("PUT", WS, {
      cookie: "owner_fresh",
      body: {
        default_tier: "standard",
        max_effort_without_approval: "high",
        allow_cloud_sessions: "block",
        allow_live_chrome: "block",
        allow_remote_plugins: "block",
        allowed_mcp_names: ["align-supervise", "chrome-devtools", "align-supervise"],
        default_session_budget_usd: 25.5,
      },
    });
    assert.equal(okPut.status, 200);
    assert.equal(okPut.json.default_tier, "standard");
    assert.equal(okPut.json.max_effort_without_approval, "high");
    assert.equal(okPut.json.allow_cloud_sessions, "block");
    assert.equal(okPut.json.allow_live_chrome, "block");
    assert.equal(okPut.json.allow_remote_plugins, "block");
    assert.deepEqual(okPut.json.allowed_mcp_names, ["align-supervise", "chrome-devtools"]);
    assert.equal(okPut.json.default_session_budget_usd, 25.5);
    assert.equal(okPut.json.updated_by, "olga");
    assert.equal(typeof okPut.json.updated_at, "string");
    assert.equal(okPut.json.available, true);

    // Audit row exists and recordTeller has human words for it
    const audits = db.all("SELECT seq, at, actor_id, action, object_id FROM v2_audit WHERE ws_id = ? AND action = 'workspace.launch_policy_updated'", WS);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actor_id, "olga");
    assert.equal(audits[0].object_id, WS);
    const told = recordTeller(memberPrincipal(WS, "olga")).tell(audits[0]);
    assert.equal(told.seen, true);
    assert.match(told.say.join(""), /launch policy/i);
    const page = recordPage(memberPrincipal(WS, "olga"));
    assert.ok(page.audit.some((a) => a.action === "workspace.launch_policy_updated"));

    // Member & granted device read the updated policy
    const readMember = await callRoute("GET", WS, { cookie: "member_fresh" });
    assert.equal(readMember.status, 200);
    assert.deepEqual(readMember.json, okPut.json);
    const readDev = await callRoute("GET", WS, { bearer: memberDevToken });
    assert.equal(readDev.status, 200);
    assert.deepEqual(readDev.json, okPut.json);
  });
});

test("strict validation rejects unknown keys, invalid enums, out-of-range numbers, control chars, and bad MCP lists", async () => {
  await withWorld(async ({ callRoute }) => {
    const invalidBodies = [
      { unknown_field: true },
      { allow_cloud_sessions: "block", extra: 1 },
      { updated_at: "2026-01-01T00:00:00.000Z" },
      { updated_by: "olga" },
      { available: true },
      { default_tier: "ultra" },
      { default_tier: "standard\u0000" },
      { default_tier: 123 },
      { max_effort_without_approval: "turbo" },
      { max_effort_without_approval: "high\n" },
      { allow_cloud_sessions: "deny" },
      { allow_cloud_sessions: null },
      { allow_live_chrome: "warn" },
      { allow_live_chrome: null },
      { allow_remote_plugins: "warn" },
      { allow_remote_plugins: false },
      { default_session_budget_usd: 0 },
      { default_session_budget_usd: -1 },
      { default_session_budget_usd: 0.009 },
      { default_session_budget_usd: 10000.01 },
      { default_session_budget_usd: "25" },
      { allowed_mcp_names: "align-supervise" },
      { allowed_mcp_names: [""] },
      { allowed_mcp_names: ["-leading-dash"] },
      { allowed_mcp_names: ["../etc/passwd"] },
      { allowed_mcp_names: ["has space"] },
      { allowed_mcp_names: ["bad/slash"] },
      { allowed_mcp_names: ["ctrl\x00char"] },
      { allowed_mcp_names: ["ctrl\nchar"] },
      { allowed_mcp_names: ["ctrl\x7fchar"] },
      { allowed_mcp_names: ["a".repeat(65)] },
      { allowed_mcp_names: [42] },
      { allowed_mcp_names: Array.from({ length: 51 }, (_, i) => `mcp_${i}`) },
    ];

    for (const body of invalidBodies) {
      const r = await callRoute("PUT", WS, { cookie: "owner_fresh", body });
      assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${r.status}`);
    }
    // Non-JSON / non-object / empty PUT bodies (P2 #13: never silently reset policy to defaults)
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh", body: "[]" })).status, 400);
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh", body: "not-json" })).status, 400);
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh", body: {} })).status, 400);
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh", body: "" })).status, 400);
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh" })).status, 400);
    assert.equal(
      (await callRoute("PUT", WS, { cookie: "owner_fresh", headers: { "content-type": "text/plain" }, body: "" })).status,
      400,
    );
    assert.equal(
      (await callRoute("PUT", WS, { cookie: "owner_fresh", headers: { "content-type": "text/plain" }, body: '{"allow_cloud_sessions":"block"}' })).status,
      400,
    );
    // Nothing was stored after all rejected attempts
    assert.equal(LP.storedLaunchPolicy(WS), null);

    // Boundary valid values succeed: budget 0.01 and 10000, 50 MCP names, empty MCP array []
    const minOk = await callRoute("PUT", WS, {
      cookie: "owner_fresh",
      body: {
        default_tier: "fast",
        max_effort_without_approval: "low",
        allow_cloud_sessions: "warn",
        allow_live_chrome: "allow",
        allow_remote_plugins: "block",
        allowed_mcp_names: Array.from({ length: 50 }, (_, i) => `mcp-${i}.server_ok`),
        default_session_budget_usd: 0.01,
      },
    });
    assert.equal(minOk.status, 200);
    assert.equal(minOk.json.allowed_mcp_names.length, 50);
    assert.equal(minOk.json.default_session_budget_usd, 0.01);

    // Empty / non-JSON PUT after a policy exists must return 400 and leave the existing policy intact!
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh" })).status, 400);
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh", body: {} })).status, 400);
    assert.equal((await callRoute("PUT", WS, { cookie: "owner_fresh", headers: { "content-type": "text/plain" } })).status, 400);
    const intact = LP.storedLaunchPolicy(WS);
    assert.equal(intact.default_tier, "fast");
    assert.equal(intact.allow_remote_plugins, "block");
    assert.equal(intact.default_session_budget_usd, 0.01);

    const maxOk = await callRoute("PUT", WS, {
      cookie: "owner_fresh",
      body: {
        default_tier: "frontier",
        max_effort_without_approval: "max",
        allow_cloud_sessions: "allow",
        allow_live_chrome: "block",
        allow_remote_plugins: "allow",
        allowed_mcp_names: [],
        default_session_budget_usd: 10000,
      },
    });
    assert.equal(maxOk.status, 200);
    assert.deepEqual(maxOk.json.allowed_mcp_names, []);
    assert.equal(maxOk.json.default_session_budget_usd, 10000);
  });
});

test("sync delivery and offline local snapshot: goalsFeed -> align sync -> hot/launch-policy.json (0600) -> readWorkspaceLaunchPolicy", async () => {
  await withWorld(async ({ callRoute, memberDevToken }) => {
    const ppMilo = memberPrincipal(WS, "milo");
    const devPrincipal = {
      kind: "device",
      deviceId: "dv_member",
      deviceName: "Laptop",
      user: { id: "milo", name: "Milo Member", email: "milo@example.test" },
      grants: new Set([WS]),
    };

    // Initially launch_policy is null in goalsFeed on schema 46
    const feed0 = goalsFeed(ppMilo, true);
    assert.equal(feed0.launch_policy, null);

    // Owner sets a workspace launch policy; goalsFeed version (ETag) changes and carries the policy
    const put1 = await callRoute("PUT", WS, {
      cookie: "owner_fresh",
      body: {
        default_tier: "standard",
        max_effort_without_approval: "high",
        allow_cloud_sessions: "block",
        allow_live_chrome: "block",
        allow_remote_plugins: "block",
        allowed_mcp_names: ["align-supervise", "chrome-devtools"],
        default_session_budget_usd: 15,
      },
    });
    assert.equal(put1.status, 200);
    const feed1 = goalsFeed(ppMilo, true);
    assert.notEqual(feed1.version, feed0.version, "goalsFeed ETag changes when launch_policy changes");
    assert.equal(feed1.launch_policy.allow_cloud_sessions, "block");
    assert.deepEqual(feed1.launch_policy.allowed_mcp_names, ["align-supervise", "chrome-devtools"]);

    // Run real align-agent syncOnce against an ephemeral loopback HTTP server (never port 3100)
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.headers.authorization !== `Bearer ${memberDevToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      if (url.pathname === "/api/v2/me") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          user: devPrincipal.user,
          device: { id: devPrincipal.deviceId, name: devPrincipal.deviceName },
          workspaces: workspacesFor(devPrincipal),
          other_workspaces: [],
        }));
        return;
      }
      if (url.pathname === "/api/v2/directives") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ directives: [], next_cursor: "0", workspaces: [WS], ended_sessions: [], budget_stamps: {} }));
        return;
      }
      if (url.pathname === `/api/v2/workspaces/${WS}/goals`) {
        const currentFeed = goalsFeed(ppMilo, true);
        const etag = `"${currentFeed.version}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json", etag });
        res.end(JSON.stringify(currentFeed));
        return;
      }
      if (url.pathname === `/api/v2/workspaces/${WS}/asks`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "0", asks: [] }));
        return;
      }
      if (url.pathname === `/api/v2/workspaces/${WS}/activity`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [] }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    assert.notEqual(port, 3100);

    const agentRoot = mkdtempSync(path.join(tmpdir(), "align-agent-lp-"));
    const homeDir = path.join(agentRoot, "home");
    const alignHome = path.join(homeDir, ".align");
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const env = {
      ...process.env,
      HOME: homeDir,
      ALIGN_HOME: alignHome,
      ALIGN_NO_AUTOSTART: "1",
      ALIGN_SERVER: `http://127.0.0.1:${port}`,
    };
    const paths = resolvePaths(env);
    let ctx;
    try {
      ctx = openCtx(env, () => undefined);
      saveCredentials(ctx.home, {
        server_url: `http://127.0.0.1:${port}`,
        device_id: devPrincipal.deviceId,
        access_token: memberDevToken,
        access_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        refresh_token: "alnr_dv_member",
        user: devPrincipal.user,
      });

      // Before sync, offline helper returns null
      assert.equal(readWorkspaceLaunchPolicy(paths, WS), null);
      assert.equal(readWorkspaceLaunchPolicy(paths), null);

      const sync1 = await syncOnce(ctx, { tailBudgetMs: 100, refreshFeeds: true });
      assert.equal(sync1.skipped, false);
      assert.equal(sync1.serverError, null);

      const hotFile = layout.launchPolicy(ctx.home);
      assert.equal(existsSync(hotFile), true);
      assert.equal(statSync(hotFile).mode & 0o777, 0o600, "hot/launch-policy.json must have mode 0600");

      // Offline reads work with Paths object, raw alignHome string, explicit workspaceId, and default workspace
      const readByWs = readWorkspaceLaunchPolicy(paths, WS);
      assert.deepEqual(readByWs, feed1.launch_policy);
      assert.deepEqual(readWorkspaceLaunchPolicy(paths), feed1.launch_policy);
      assert.deepEqual(readWorkspaceLaunchPolicy(alignHome, WS), feed1.launch_policy);
      assert.equal(readWorkspaceLaunchPolicy(paths, "ws_other"), null);

      // catchUpOtherBuilds must NOT treat hot/launch-policy.json as an older build's session hot file
      assert.equal(catchUpOtherBuilds(ctx, true), 0);

      // Owner updates launch policy -> next sync picks up updated snapshot via changed ETag
      const put2 = await callRoute("PUT", WS, {
        cookie: "owner_fresh",
        body: {
          default_tier: "frontier",
          max_effort_without_approval: "medium",
          allow_cloud_sessions: "warn",
          allow_live_chrome: "allow",
          allow_remote_plugins: "block",
          allowed_mcp_names: null,
          default_session_budget_usd: 40,
        },
      });
      assert.equal(put2.status, 200);

      const sync2 = await syncOnce(ctx, { tailBudgetMs: 100, refreshFeeds: true });
      assert.equal(sync2.serverError, null);
      const updated = readWorkspaceLaunchPolicy(paths, WS);
      assert.equal(updated.default_tier, "frontier");
      assert.equal(updated.max_effort_without_approval, "medium");
      assert.equal(updated.allow_cloud_sessions, "warn");
      assert.equal(updated.allow_live_chrome, "allow");
      assert.equal(updated.allow_remote_plugins, "block");
      assert.equal(updated.allowed_mcp_names, null);
      assert.equal(updated.default_session_budget_usd, 40);
      assert.equal(statSync(hotFile).mode & 0o777, 0o600);

      // Multi-workspace disambiguation (unified strictest intersection matching supervision/engine/recipes.ts) + corrupt file fail-safe
      writeWorkspaceLaunchPolicies(
        alignHome,
        {
          [WS]: { ...updated, default_tier: "frontier", allow_cloud_sessions: "warn", allowed_mcp_names: ["align-supervise", "internal"], default_session_budget_usd: 40 },
          [WS2]: { ...updated, default_tier: "fast", allow_cloud_sessions: "block", allowed_mcp_names: ["align-supervise"], default_session_budget_usd: 12 },
        },
        null,
      );
      assert.equal(readWorkspaceLaunchPolicy(paths, WS).allow_cloud_sessions, "warn");
      assert.equal(readWorkspaceLaunchPolicy(paths, WS2).allow_cloud_sessions, "block");
      // Without workspaceId, strictest intersection wins across all synced workspaces (100% agreement with recipes.ts)
      const mergedHot = readWorkspaceLaunchPolicy(paths);
      const mergedRecipes = readWorkspaceLaunchPolicySnapshot(alignHome);
      assert.equal(mergedHot.default_tier, "fast");
      assert.equal(mergedHot.allow_cloud_sessions, "block");
      assert.deepEqual(mergedHot.allowed_mcp_names, ["align-supervise"]);
      assert.equal(mergedHot.default_session_budget_usd, 12);
      assert.equal(mergedHot.default_tier, mergedRecipes.default_tier);
      assert.equal(mergedHot.allow_cloud_sessions, mergedRecipes.allow_cloud_sessions);
      assert.deepEqual(mergedHot.allowed_mcp_names, mergedRecipes.allowed_mcp_names);
      assert.equal(mergedHot.default_session_budget_usd, mergedRecipes.default_session_budget_usd);

      // Corrupt JSON fails cleanly to null
      writeFileSync(hotFile, "{corrupt json", { mode: 0o600 });
      chmodSync(hotFile, 0o600);
      assert.equal(readWorkspaceLaunchPolicy(paths, WS), null);
    } finally {
      ctx?.db.close();
      await new Promise((resolve) => server.close(resolve));
      rmSync(agentRoot, { recursive: true, force: true });
    }
  });
});

test("Gap #16: align doctor (cmdDoctor --json) detects workspace launch policy drift across recipes, local MCP configs, and env overrides", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "align-doctor-lp-"));
  const homeDir = path.join(root, "home");
  const alignHome = path.join(homeDir, ".align");
  const supHome = path.join(homeDir, ".align-local");
  const repoDir = path.join(root, "repo");
  mkdirSync(alignHome, { recursive: true, mode: 0o700 });
  mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  mkdirSync(path.join(repoDir, ".align"), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(homeDir, ".claude"), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(homeDir, ".codex"), { recursive: true, mode: 0o700 });

  writeWorkspaceLaunchPolicies(
    alignHome,
    {
      [WS]: {
        default_tier: "fast",
        max_effort_without_approval: "medium",
        allow_cloud_sessions: "block",
        allow_live_chrome: "block",
        allow_remote_plugins: "block",
        allowed_mcp_names: ["align-supervise"],
        default_session_budget_usd: 10,
        updated_at: "2026-12-25T15:00:00.000Z",
        updated_by: "olga",
      },
    },
    WS,
  );
  writeFileSync(
    path.join(repoDir, ".align", "recipes.json"),
    JSON.stringify({ recipes: { big: { tier: "frontier", effort: "high", with: ["chrome-devtools"] } } }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(repoDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { bad_local_mcp: { command: "node" } } }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(homeDir, ".claude", "settings.json"),
    JSON.stringify({ mcpServers: { bad_claude_mcp: { command: "npx" } } }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(homeDir, ".codex", "config.toml"),
    '[mcp_servers.bad_codex_mcp]\ncommand = "node"\n',
    { mode: 0o600 },
  );

  const env = {
    ...process.env,
    HOME: homeDir,
    ALIGN_HOME: alignHome,
    ALIGN_SUPERVISION_HOME: supHome,
    ALIGN_NO_AUTOSTART: "1",
    ANTHROPIC_API_KEY: "sk-synthetic-doctor",
  };
  let captured = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  const origExit = process.exitCode;
  process.stdout.write = ((chunk) => {
    captured += String(chunk);
    return true;
  });
  try {
    await cmdDoctor(env, ["--json"], repoDir);
  } finally {
    process.stdout.write = origWrite;
    process.exitCode = origExit;
    rmSync(root, { recursive: true, force: true });
  }
  const report = JSON.parse(captured);
  const lpCheck = report.checks.find((c) => c.name === "launch policy");
  assert.ok(lpCheck, "cmdDoctor must emit launch policy check");
  assert.equal(lpCheck.level, "WARN");
  assert.match(lpCheck.detail, /mcp=\[align-supervise\]/);
  assert.match(lpCheck.detail, /bad_local_mcp/);
  assert.match(lpCheck.detail, /bad_claude_mcp/);
  assert.match(lpCheck.detail, /bad_codex_mcp/);
  assert.match(lpCheck.detail, /ANTHROPIC_API_KEY/);
});
