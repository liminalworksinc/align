import { randomBytes } from "node:crypto";
import { z } from "zod";
import { liveGrant } from "../oauth/grants";
import { FIXTURE_KINDS, WORKSTREAM_SCOPES, type FixtureKind, type WorkstreamGrant, type WorkstreamScope } from "../../packages/align-agent/src/supervision/coordination/types";
import { all, get, LIVE_WS, run, tx } from "./db";
import { badRequest, notFound } from "./errors";

const WORKSPACE_ID = /^ws_[a-z2-7]{24}$/;

// Instrumentation calls startup() before serving. Share the snapshot across Next's server bundles;
// request handlers never reload the environment or derive release policy from request data.
const runtime = globalThis as typeof globalThis & {
  __alignCoordinationPolicy?: Readonly<{ hosted: boolean; enabled: boolean; allows: (workspace: string) => boolean }>;
};

export function initCoordinationPolicy(env: NodeJS.ProcessEnv = process.env) {
  if (runtime.__alignCoordinationPolicy) return;
  const hosted = env.HOSTED === "1";
  const list = hosted ? (env.ALIGN_PILOT1_HOSTED_WORKSPACES ?? "").trim() : "";
  const entries = list ? list.split(",").map((id) => id.trim()) : [];
  // One malformed entry clears the entire list; never partially enable a mistyped configuration.
  const allowed = new Set(entries.every((id) => WORKSPACE_ID.test(id)) ? entries : []);
  runtime.__alignCoordinationPolicy = Object.freeze({
    hosted,
    enabled: env.ALIGN_PILOT1_COORDINATION === "1" && (!hosted || allowed.size > 0),
    allows: (workspace: string) => !hosted || allowed.has(workspace),
  });
}

export const coordinationEnabled = () => runtime.__alignCoordinationPolicy?.enabled === true;
const coordinationInWorkspace = (workspace: string) => coordinationEnabled() && runtime.__alignCoordinationPolicy?.allows(workspace) === true;

export function requireCoordination() {
  if (!coordinationEnabled()) throw notFound();
}

// Export has no authenticated workspace or transfer contract. Keep it absent in Mode H.
export function requireLoopbackCoordination() {
  if (!coordinationEnabled() || runtime.__alignCoordinationPolicy?.hosted !== false) throw notFound();
}

function requireCoordinationWorkspace(workspace: string) {
  if (!coordinationInWorkspace(workspace)) throw notFound();
}

export const coordinationId = (prefix: string) => `${prefix}_${randomBytes(18).toString("base64url")}`;
export const coordId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_-]{24}$`));
export const workstreamIdSchema = coordId("cw");
export const workstreamGrantIdSchema = coordId("cg");
const workspaceId = z.string().regex(WORKSPACE_ID);
const deviceId = z.string().regex(/^dv_[a-z2-7]{24}$/);
export const registerSchema = z.strictObject({
  workspaceId, adapterId: deviceId, repoId: z.string().regex(/^repo_[a-f0-9]{32}$/),
  baseSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), fixtureKind: z.enum(FIXTURE_KINDS),
});
export const issueSchema = z.strictObject({
  workstreamId: workstreamIdSchema, oauthGrantId: z.string().regex(/^gr_[A-Za-z0-9_-]{16}$/),
  scopes: z.array(z.enum(WORKSTREAM_SCOPES)).min(1).max(WORKSTREAM_SCOPES.length).refine((v) => new Set(v).size === v.length),
  ttlSeconds: z.number().int().min(1).max(24 * 60 * 60),
});
export const revokeSchema = z.strictObject({ grantId: workstreamGrantIdSchema });

export function strictInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw badRequest("Expected only the documented fixture metadata fields", "invalid_fixture_metadata");
  return parsed.data;
}

export interface AppActor {
  principal: string;
  workspaceId: string;
  oauthGrantId: string;
  expiresAt: number;
}
export interface AdapterActor { principal: string; adapterId: string; tokenHash: string }
interface WorkstreamRow {
  workstream_id: string; ws_id: string; owner_id: string; adapter_id: string;
  repo_id: string; base_sha: string; fixture_kind: FixtureKind;
}
export interface GrantBinding extends WorkstreamRow {
  grant_id: string; oauth_grant_id: string; grantee_id: string;
  scope_mask: number; created_at: number; expires_at: number; revoked_at: number | null;
}

const scopeBit = (scope: WorkstreamScope) => 1 << WORKSTREAM_SCOPES.indexOf(scope);
const scopeNames = (mask: number) => WORKSTREAM_SCOPES.filter((scope) => mask & scopeBit(scope));

function liveOwner(ws: string, owner: string) {
  return !!get(`SELECT 1 FROM v2_members WHERE ws_id=? AND user_id=? AND role='owner' AND ${LIVE_WS("ws_id")}`, ws, owner);
}
function adapterAllowed(ws: string, owner: string, adapter: string) {
  return !!get(`SELECT 1 FROM v2_devices d JOIN v2_device_grants g ON g.device_id=d.id
    WHERE d.id=? AND d.user_id=? AND d.revoked_at IS NULL AND g.ws_id=?`, adapter, owner, ws);
}
function workstream(id: string): WorkstreamRow | undefined {
  return get<WorkstreamRow>("SELECT w.*, w.id AS workstream_id FROM v2_coord_workstreams w WHERE w.id=?", id);
}

const bindingsSql = `SELECT w.*, w.id AS workstream_id, g.id AS grant_id, g.oauth_grant_id, g.grantee_id,
  g.scope_mask, g.created_at, g.expires_at, g.revoked_at FROM v2_coord_grants g JOIN v2_coord_workstreams w ON w.id=g.workstream_id`;
const grantBinding = (id: string) => get<GrantBinding>(`${bindingsSql} WHERE g.id=?`, id);

function liveBinding(g: GrantBinding, now: number) {
  if (!coordinationInWorkspace(g.ws_id) || g.revoked_at !== null || g.expires_at <= now || !liveOwner(g.ws_id, g.owner_id) || !adapterAllowed(g.ws_id, g.owner_id, g.adapter_id)) return false;
  const app = liveGrant(g.oauth_grant_id);
  return app?.ws_id === g.ws_id && app.user_id === g.grantee_id;
}

export function grantForApp(actor: AppActor, id: string, scope: WorkstreamScope, now: number): GrantBinding {
  requireCoordinationWorkspace(actor.workspaceId);
  const g = grantBinding(id);
  if (!g || g.oauth_grant_id !== actor.oauthGrantId || g.grantee_id !== actor.principal || g.ws_id !== actor.workspaceId ||
    actor.expiresAt <= now || !liveBinding(g, now) || !(g.scope_mask & scopeBit(scope))) throw notFound();
  return g;
}

export function requireAdapter(actor: AdapterActor, now: number) {
  const access = get<{ expires_at: string }>(`SELECT t.expires_at FROM v2_device_tokens t JOIN v2_devices d ON d.id=t.device_id
    WHERE t.token_hash=? AND t.kind='access' AND d.id=? AND d.user_id=? AND d.revoked_at IS NULL`, actor.tokenHash, actor.adapterId, actor.principal);
  if (!access || !(Date.parse(access.expires_at) > now)) throw notFound();
}

export function requireWorkstreamAdapter(actor: AdapterActor, id: string, now: number) {
  requireAdapter(actor, now);
  const w = workstream(id);
  if (!w || !coordinationInWorkspace(w.ws_id) || w.owner_id !== actor.principal || w.adapter_id !== actor.adapterId ||
    !liveOwner(w.ws_id, w.owner_id) || !adapterAllowed(w.ws_id, w.owner_id, w.adapter_id)) throw notFound();
}

export function grantForAdapter(actor: AdapterActor, id: string, now: number): GrantBinding {
  requireAdapter(actor, now);
  const g = grantBinding(id);
  if (!g || g.owner_id !== actor.principal || g.adapter_id !== actor.adapterId || !liveBinding(g, now)) throw notFound();
  return g;
}

/** Only an app with at least one live workstream grant gets the pilot tool surface. Each call still checks its own scope. */
export function appHasWorkstreamGrant(actor: AppActor): boolean {
  const now = Date.now();
  return coordinationInWorkspace(actor.workspaceId) && actor.expiresAt > now && all<GrantBinding>(`${bindingsSql}
    WHERE w.ws_id=? AND g.oauth_grant_id=? AND g.grantee_id=? AND g.revoked_at IS NULL AND g.expires_at>?`,
  actor.workspaceId, actor.oauthGrantId, actor.principal, now).some((g) => liveBinding(g, now));
}

export function discoverCoordination(actor: AppActor) {
  requireCoordinationWorkspace(actor.workspaceId);
  return tx(() => {
    const now = Date.now();
    if (actor.expiresAt <= now) return [];
    return all<GrantBinding>(`${bindingsSql} WHERE w.ws_id=? AND g.oauth_grant_id=? AND g.grantee_id=?
      AND g.expires_at>? AND g.revoked_at IS NULL AND (g.scope_mask & ?)<>0 ORDER BY g.id`,
    actor.workspaceId, actor.oauthGrantId, actor.principal, now, scopeBit("discover"))
      .filter((g) => liveBinding(g, now))
      .map((g) => ({ grantId: g.grant_id, workstreamId: g.workstream_id, fixtureKind: g.fixture_kind, scopes: scopeNames(g.scope_mask), expiresAt: g.expires_at }));
  });
}

export function registerWorkstream(owner: string, input: unknown) {
  requireCoordination();
  const p = strictInput(registerSchema, input);
  return tx(() => {
    requireCoordinationWorkspace(p.workspaceId);
    if (!liveOwner(p.workspaceId, owner) || !adapterAllowed(p.workspaceId, owner, p.adapterId)) throw notFound();
    const workstreamId = coordinationId("cw");
    run(`INSERT INTO v2_coord_workstreams (id,ws_id,owner_id,adapter_id,repo_id,base_sha,fixture_kind) VALUES (?,?,?,?,?,?,?)`,
      workstreamId, p.workspaceId, owner, p.adapterId, p.repoId, p.baseSha, p.fixtureKind);
    return { workstreamId };
  });
}

export function issueWorkstreamGrant(owner: string, input: unknown): Promise<WorkstreamGrant> {
  requireCoordination();
  const p = strictInput(issueSchema, input);
  return tx(() => {
    const w = workstream(p.workstreamId);
    if (!w || !coordinationInWorkspace(w.ws_id) || w.owner_id !== owner || !liveOwner(w.ws_id, owner) || !adapterAllowed(w.ws_id, owner, w.adapter_id)) throw notFound();
    const app = liveGrant(p.oauthGrantId);
    if (!app || app.ws_id !== w.ws_id) throw notFound();
    const createdAt = Date.now();
    const expiresAt = Math.min(createdAt + p.ttlSeconds * 1000, app.refresh_exp);
    if (expiresAt <= createdAt) throw notFound();
    const grantId = coordinationId("cg");
    run(`INSERT INTO v2_coord_grants (id,workstream_id,oauth_grant_id,grantee_id,scope_mask,created_at,expires_at) VALUES (?,?,?,?,?,?,?)`,
      grantId, p.workstreamId, p.oauthGrantId, app.user_id, p.scopes.reduce((mask, scope) => mask | scopeBit(scope), 0), createdAt, expiresAt);
    return { grantId, workstreamId: p.workstreamId, ownerPrincipal: owner, granteePrincipal: app.user_id,
      oauthGrantId: app.id, adapterId: w.adapter_id, repoId: w.repo_id, scopes: p.scopes, createdAt, expiresAt };
  });
}

export function revokeWorkstreamGrant(owner: string, input: unknown) {
  requireCoordination();
  const p = strictInput(revokeSchema, input);
  return tx(() => {
    const g = grantBinding(p.grantId);
    if (!g || !coordinationInWorkspace(g.ws_id) || g.owner_id !== owner || !liveOwner(g.ws_id, owner)) throw notFound();
    const revokedAt = g.revoked_at ?? Date.now();
    run("UPDATE v2_coord_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL", revokedAt, g.grant_id);
    return { grantId: g.grant_id, revokedAt };
  });
}
