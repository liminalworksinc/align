import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { signPayload } from "../secret";
import { config } from "../config";
import { accessAudienceMatches, mcpAuthority, resourceIndicatorsMatch, SCOPE, supportedScopes } from "./mcp-authority.mts";
import { ClientUnreachable, redirectAllowed, resolveClient, type OAuthClient } from "./clients";
import { createGrant, liveGrant, newGrantId, parseRefresh, removeGrant, rotateGrant } from "./grants";

export { authServerMetadata, protectedResourceMetadata, MCP_PATH, PRM_PATH, SCOPE, EVIDENCE_SCOPE } from "./mcp-authority.mts";

// The OAuth 2.1 authorization server for Align's MCP endpoint (MCP authorization spec 2026-07-28): authorization code
// with PKCE S256 only, public clients (CIMD or DCR, lib/oauth/clients.ts), refresh token rotation, RFC 8707 resource
// binding and RFC 9207 iss. A person approves an app while recently signed in to Align (Better Auth) and picks one of
// their v2 workspaces, so an app reads exactly one workspace, as that person. Scopes: goals:read (always granted, the
// default: the app only reads) and changes:evidence (opt-in: granted only when the authorization request asks for it,
// and named on the consent page; it lets the app add agent-reported evidence links, lib/mcp/register.ts). A grant
// records its scopes and a refresh never widens them. Access tokens are stateless, alm.<payload>.<HMAC>, 1 hour,
// checked against the grant and the membership on every call so that "Disconnect", leaving and removal work at once. Codes live in memory for 60 s: a
// restart drops them and the app simply asks again.

/** The scopes an authorization request asks for, as Align grants them: goals:read always, changes:evidence only when
 *  named. Unknown scopes are ignored (RFC 6749 section 3.3 lets a server grant less than asked). */
export function grantedScopes(asked: string | null | undefined): string[] {
  const names = (asked ?? "").split(" ").filter(Boolean);
  return supportedScopes().filter((s) => s === SCOPE || names.includes(s));
}
const ACCESS_TTL_S = 60 * 60;
const CODE_TTL_MS = 60 * 1000;

/** Request authority uses the existing Host allowlist; never use forwarded or request-URL hostnames. */
export function authorityFromHost(host: string | null) {
  const { hosted, allowedHosts } = config();
  return mcpAuthority(host, hosted, allowedHosts);
}
export const authorityOf = (req: Request) => authorityFromHost(req.headers.get("host"));
export const originOf = (req: Request) => authorityOf(req).origin;

// ---- access tokens ----

export interface McpGrant {
  ws: string;
  uid: string;
  grant: string;
  client_id: string;
  exp: number; // seconds
  /** This token's scopes: the ones it was minted with, never more than its grant holds. */
  scopes: string[];
}

const macOf = (payload: string) => signPayload(`alm.${payload}`); // domain-separated from refresh-token hashes (alr.)
const WS_ID = /^ws_[a-z2-7]{24}$/;

function mintAccess(ws: string, uid: string, grant: string, clientId: string, aud: string, scopes: string[]) {
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TTL_S;
  const payload = Buffer.from(JSON.stringify({ kind: "mcp", ws, uid, gid: grant, cid: clientId, aud, exp, scp: scopes.join(" ") })).toString("base64url");
  return `alm.${payload}.${macOf(payload)}`;
}

/** The grant behind an `alm.` access token for this resource, or null (bad MAC, expired, other audience, revoked,
 *  or its person is no longer a member of the workspace). Needs the v2 database open (lib/v2/init.ts ready()). */
export function readMcpToken(token: string | undefined, authority: ReturnType<typeof authorityOf>): McpGrant | null {
  if (!authority.valid) return null;
  if (!token?.startsWith("alm.")) return null;
  const [, payload, mac, extra] = token.split(".");
  if (!payload || !mac || extra !== undefined) return null;
  const good = macOf(payload);
  if (good.length !== mac.length || !timingSafeEqual(Buffer.from(good), Buffer.from(mac))) return null;
  let p: { kind?: unknown; ws?: unknown; uid?: unknown; gid?: unknown; cid?: unknown; aud?: unknown; exp?: unknown; scp?: unknown };
  try {
    p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!p || p.kind !== "mcp" || typeof p.ws !== "string" || !WS_ID.test(p.ws) || typeof p.uid !== "string" || typeof p.gid !== "string") return null;
  // The signed resource contains the effective issuer. No separate issuer claim exists on these credentials.
  if (!accessAudienceMatches(p.aud, authority) || typeof p.exp !== "number" || !Number.isFinite(p.exp) || p.exp <= Date.now() / 1000) return null;
  const grant = liveGrant(p.gid);
  if (!grant || grant.client_id !== p.cid || grant.user_id !== p.uid || grant.ws_id !== p.ws) return null;
  // The grant is the authority: a token can only narrow it.
  const held = grantedScopes(grant.scope);
  const minted = typeof p.scp === "string" ? p.scp.split(" ") : [SCOPE];
  return { ws: grant.ws_id, uid: grant.user_id, grant: grant.id, client_id: grant.client_id, exp: p.exp, scopes: held.filter((x) => minted.includes(x)) };
}

// ---- authorization requests ----

export interface AuthorizeRequest {
  client: OAuthClient;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  resource: string;
  /** What the person is asked to allow: goals:read, plus changes:evidence when the app asked for it. */
  scopes: string[];
}

export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest }
  | { ok: false; fatal: string } // shown on Align's page: the redirect itself can't be trusted
  | { ok: false; redirect: string }; // sent back to the app as an OAuth error

/** RFC 9207: every response to the redirect URI names the issuer, so an app can't be fooled by another server. */
export function redirectWith(uri: string, params: Record<string, string | null>, origin: string): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries({ ...params, iss: origin })) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

const CHALLENGE = /^[A-Za-z0-9._~-]{43,128}$/;

export async function checkAuthorize(q: Record<string, string | undefined>, authority: ReturnType<typeof authorityOf>): Promise<AuthorizeCheck> {
  if (!authority.valid) return { ok: false, fatal: "Use the server’s public address to connect Align." };
  const { origin, resource } = authority;
  let client: OAuthClient | null;
  try {
    client = await resolveClient(q.client_id);
  } catch (e) {
    if (e instanceof ClientUnreachable) return { ok: false, fatal: `Align couldn’t reach ${e.message} to check this app. Reload this page in a minute.` };
    throw e;
  }
  if (!client) return { ok: false, fatal: "Align doesn’t recognize this app. Remove it and add Align again." };
  const redirect = q.redirect_uri;
  if (!redirect || !redirectAllowed(client, redirect)) return { ok: false, fatal: "This app asked Align to send you somewhere it didn’t register. Nothing was shared." };
  const state = q.state && q.state.length <= 500 ? q.state : null;
  const fail = (error: string, description: string): AuthorizeCheck => ({ ok: false, redirect: redirectWith(redirect, { error, error_description: description, state }, origin) });
  if (q.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  if (!q.code_challenge || !CHALLENGE.test(q.code_challenge) || q.code_challenge_method !== "S256") return fail("invalid_request", "PKCE with S256 is required");
  if (!resourceIndicatorsMatch(q.resource === undefined ? [] : [q.resource], resource)) return fail("invalid_target", `The only resource here is ${resource}`);
  return { ok: true, request: { client, redirect_uri: redirect, state, code_challenge: q.code_challenge, resource, scopes: grantedScopes(q.scope) } };
}

// ---- codes ----

interface CodeEntry {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  challenge: string;
  resource: string;
  ws: string;
  user_id: string;
  scopes: string[];
  exp: number;
  used: { grant: string } | null;
}

const g = globalThis as unknown as { __alignOAuthCodes?: Map<string, CodeEntry> };
const codes = (g.__alignOAuthCodes ??= new Map());

/** After the person approves: a single-use code for the app, bound to its client, redirect, PKCE challenge, resource,
 *  person and workspace. */
export function issueCode(r: AuthorizeRequest, ws: string, userId: string): string {
  const now = Date.now();
  for (const [k, v] of codes) if (v.exp + CODE_TTL_MS < now) codes.delete(k); // kept a while past expiry to catch reuse
  while (codes.size >= 1000) codes.delete(codes.keys().next().value!);
  const code = randomBytes(32).toString("base64url");
  codes.set(code, {
    client_id: r.client.client_id,
    client_name: r.client.client_name,
    redirect_uri: r.redirect_uri,
    challenge: r.code_challenge,
    resource: r.resource,
    ws,
    user_id: userId,
    scopes: r.scopes,
    exp: now + CODE_TTL_MS,
    used: null,
  });
  return code;
}

// ---- token endpoint ----

export class TokenError extends Error {
  constructor(public error: string, description: string, public status = 400) {
    super(description);
  }
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export async function exchange(form: URLSearchParams, authority: ReturnType<typeof authorityOf>): Promise<TokenResponse> {
  if (!authority.valid) throw new TokenError("invalid_target", "Use the server’s public address to connect Align.");
  const type = form.get("grant_type");
  const clientId = form.get("client_id") ?? "";
  const { resource } = authority;
  if (!resourceIndicatorsMatch(form.getAll("resource"), resource)) {
    throw new TokenError("invalid_target", `The only resource here is ${resource}`);
  }
  if (type === "authorization_code") {
    const code = form.get("code") ?? "";
    const entry = codes.get(code);
    if (!entry) throw new TokenError("invalid_grant", "Unknown or expired code");
    if (entry.resource !== resource) throw new TokenError("invalid_target", "The code was issued for another resource");
    if (entry.used) {
      // A code presented twice was intercepted or replayed: revoke what the first use got (OAuth 2.1 section 4.1.3).
      codes.delete(code);
      await removeGrant(entry.used.grant).catch(() => undefined);
      throw new TokenError("invalid_grant", "This code was already used");
    }
    if (entry.exp <= Date.now()) throw new TokenError("invalid_grant", "Unknown or expired code");
    if (entry.client_id !== clientId) throw new TokenError("invalid_grant", "The code was issued to another app");
    if (entry.redirect_uri !== form.get("redirect_uri")) throw new TokenError("invalid_grant", "redirect_uri doesn't match the authorization request");
    const verifier = form.get("code_verifier") ?? "";
    if (!CHALLENGE.test(verifier) || s256(verifier) !== entry.challenge) throw new TokenError("invalid_grant", "PKCE verification failed");
    // The grant id is fixed before the await, so a replay that arrives while the grant is being written still
    // revokes it (removeGrant's transaction queues behind createGrant's).
    entry.used = { grant: newGrantId() };
    const created = await createGrant(
      { ws: entry.ws, user_id: entry.user_id, client_id: entry.client_id, client_name: entry.client_name, redirect_host: new URL(entry.redirect_uri).host, scopes: entry.scopes },
      entry.used.grant,
    );
    // The workspace was deleted, or the person left or was removed, while the code was outstanding: it is worth nothing.
    if (!created) throw new TokenError("invalid_grant", "You are no longer a member of this workspace");
    const { grant, refresh_token } = created;
    const scopes = grantedScopes(grant.scope);
    return {
      access_token: mintAccess(grant.ws_id, grant.user_id, grant.id, grant.client_id, resource, scopes),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token,
      scope: scopes.join(" "),
    };
  }
  if (type === "refresh_token") {
    const r = parseRefresh(form.get("refresh_token"));
    // Authenticate the refresh secret and client before checking scope widening (RFC 6749 section 6),
    // and check before rotating so a refused widening does not spend a live refresh token.
    const asked = form.get("scope");
    const names = (asked ?? "").split(" ").filter(Boolean);
    const out = r
      ? await rotateGrant(r.ws, r.id, r.secret, clientId, (stored) => {
          const had = grantedScopes(stored);
          return !names.some((x) => !had.includes(x));
        }).catch(() => null)
      : null;
    if (!out) throw new TokenError("invalid_grant", "This sign-in has ended. Connect Align again.");
    if ("invalidScope" in out) {
      const had = grantedScopes(out.invalidScope);
      throw new TokenError("invalid_scope", `This app was allowed ${had.join(" ")} only. Connect Align again to allow more.`);
    }
    const held = grantedScopes(out.grant.scope);
    const scopes = asked === null ? held : held.filter((x) => x === SCOPE || names.includes(x));
    return {
      access_token: mintAccess(out.grant.ws_id, out.grant.user_id, out.grant.id, out.grant.client_id, resource, scopes),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: out.refresh_token,
      scope: scopes.join(" "),
    };
  }
  throw new TokenError("unsupported_grant_type", "Use authorization_code or refresh_token");
}
