import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { EVIDENCE_INSTRUCTIONS, registerAlign, SERVER_INSTRUCTIONS } from "@/lib/mcp/register";
import { noteGrantUse } from "@/lib/oauth/grants";
import { authorityOf, EVIDENCE_SCOPE, PRM_PATH, readMcpToken, SCOPE } from "@/lib/oauth/server";
import { deviceFromAccessToken } from "@/lib/v2/devices";
import { ready } from "@/lib/v2/init";
import { mcpOriginAllowed, withoutMcpBearer } from "@/lib/oauth/mcp-request.mts";

// Read-only MCP server by default (specs/align/mcp.md): a connected AI app or a paired device reads, as one person, the
// goals (with their limits), change requests, decision records, directives, asks between teams and agent activity of a
// v2 workspace. No tool can create, change, propose or approve. An app the person allowed the opt-in scope changes:evidence gets one more tool,
// align_add_change_request_evidence (an agent-reported evidence link on a request the person may act on): it is
// listed only for such a token, and a call to it from any other token gets 403 insufficient_scope.
const serverInfo = { name: "align", version: "0.2.0" };
const EVIDENCE_TOOL = "align_add_change_request_evidence";
const readOnly = createMcpHandler((s) => registerAlign(s, { evidence: false }), { serverInfo, instructions: SERVER_INSTRUCTIONS });
const withEvidence = createMcpHandler((s) => registerAlign(s, { evidence: true }), { serverInfo, instructions: EVIDENCE_INSTRUCTIONS });
/** withMcpAuth verified the token. Pick the handler matching its granted scopes. */
const byScope = (req: Request) => {
  const info = (req as Request & { auth?: AuthInfo }).auth;
  const evidence = info?.scopes.includes(EVIDENCE_SCOPE);
  return (evidence ? withEvidence : readOnly)(withoutMcpBearer(req, info));
};

/**
 * Two kinds of bearer token, in Mode L and hosted alike:
 * - `alm.` from Align's OAuth flow (lib/oauth/server.ts): one person, the one workspace chosen at consent.
 * - `alnd_` v2 device access tokens (lib/v2/devices.ts): the device's person, its granted workspaces where they are
 *   still a member.
 * Anything else (an `agt.` agent token, a former static token, a device refresh token) is 401.
 */
async function verifyToken(authority: ReturnType<typeof authorityOf>, bearerToken?: string): Promise<AuthInfo | undefined> {
  if (!authority.valid || !bearerToken) return undefined;
  await ready();
  if (bearerToken.startsWith("alm.")) {
    const app = readMcpToken(bearerToken, authority);
    if (!app) return undefined;
    // Connected, not read: initialize and tools/list land here too. A goal read is noted by the tools that return goal
    // content (lib/mcp/register.ts readGoals).
    noteGrantUse(app.grant);
    return { token: "", clientId: app.client_id, scopes: app.scopes, expiresAt: app.exp, extra: { kind: "app", uid: app.uid, workspaces: [app.ws], grant: app.grant } };
  }
  const dev = await deviceFromAccessToken(bearerToken);
  if (!dev) return undefined;
  // A device token on MCP reads only: pairing names no scopes, so it never holds changes:evidence. (The device can still
  // add an agent-reported link through the v2 route, POST .../change-requests/{id}/evidence.)
  return { token: "", clientId: `device:${dev.deviceId}`, scopes: [SCOPE], extra: { kind: "device", uid: dev.user.id, workspaces: [...dev.grants].sort() } };
}

const MAX_MCP_BODY_BYTES = 256 * 1024;

/** Bounded streaming body read so chunked requests cannot exhaust memory pre-auth. Returns null if over limit. */
async function readBoundedMcpBody(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get("content-length") || 0) > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Whether a POST body is a tools/call of the evidence tool (alone or in a batch), or too large pre-auth. */
async function inspectMcpBody(req: Request): Promise<"too_large" | "evidence" | "read"> {
  if (req.method !== "POST") return "read";
  let text: string | null;
  try {
    text = await readBoundedMcpBody(req.clone(), MAX_MCP_BODY_BYTES);
  } catch {
    return "read";
  }
  if (text === null) return "too_large";
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "read";
  }
  const isCall = (m: unknown) => !!m && typeof m === "object" && (m as { method?: unknown }).method === "tools/call" && (m as { params?: { name?: unknown } }).params?.name === EVIDENCE_TOOL;
  return (Array.isArray(body) ? body.some(isCall) : isCall(body)) ? "evidence" : "read";
}

async function route(req: Request): Promise<Response> {
  // The MCP endpoint is for apps and CLIs, which send no Origin. A browser page always does, so any Origin is refused
  // in every mode (the MCP transport spec's DNS-rebinding rule; the same rule as lib/v2/http.ts device routes).
  if (!mcpOriginAllowed(req.headers)) return Response.json({ error: "Browsers can't call this endpoint" }, { status: 403 });
  const kind = await inspectMcpBody(req);
  if (kind === "too_large") return Response.json({ error: "Request body is too large" }, { status: 413 });
  // The 401 challenge names this server's own metadata URL (RFC 9728), from the Host the request used. A call to the
  // evidence tool needs both scopes, so a token without changes:evidence gets mcp-handler's 403 insufficient_scope
  // challenge naming them (the MCP authorization spec's step-up answer).
  const scopes = kind === "evidence" ? [SCOPE, EVIDENCE_SCOPE] : [SCOPE];
  const authority = authorityOf(req);
  const auth = withMcpAuth(byScope, (_req, bearerToken) => verifyToken(authority, bearerToken), {
    required: true, requiredScopes: scopes, resourceMetadataPath: PRM_PATH, resourceUrl: authority.origin,
  });
  return challenge401(req, await auth(req));
}

/** mcp-handler says "No authorization provided" for every 401, even when a token was sent: a client that got its token
 *  minutes ago would look in the wrong place. When the request carried a bearer token, the challenge says the token
 *  was refused instead (same 401, same error code invalid_token). When it carried none, the challenge has no error
 *  code or description at all, only where to get a token (RFC 6750 section 3.1: a request without credentials gets no
 *  error information); the JSON body keeps mcp-handler's words. */
const TOKEN_REFUSED = "The access token is invalid, expired or revoked. Connect the app again.";
async function challenge401(req: Request, res: Response): Promise<Response> {
  if (res.status !== 401) return res;
  const headers = new Headers(res.headers);
  const www = headers.get("www-authenticate");
  if (!/^bearer\s+\S/i.test(req.headers.get("authorization") ?? "")) {
    if (www) headers.set("www-authenticate", www.replace(/\s*error(?:_description)?="(?:[^"\\]|\\.)*",?/g, "").replace(/^Bearer,?\s*/i, "Bearer ").trim());
    return new Response(res.body, { status: 401, headers });
  }
  const fix = (t: string) => t.replaceAll("No authorization provided", TOKEN_REFUSED);
  if (www) headers.set("www-authenticate", fix(www));
  headers.delete("content-length");
  return new Response(fix(await res.text()), { status: 401, headers });
}

export { route as GET, route as POST, route as DELETE };
