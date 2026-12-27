import { randomUUID } from "node:crypto";
import { connection } from "next/server";
import { config, hostAllowed } from "../config";
import { clientNet } from "../ratelimit";
import { getAuth, isRecentSignIn, reauthMessage } from "./auth";
import { publicOrigin, trustedIpHeader } from "./config";
import { deviceFromAccessToken, userById, type DevicePrincipal, type UserRef } from "./devices";
import { buildCommit, safeError } from "./error-log";
import { HttpError, V2Error, badRequest } from "./errors";
import { ready } from "./init";
import type { Body } from "./validate";

// Route plumbing for /api/v2 and OAuth JSON routes: error mapping, credentials, same-site/origin guards, and capped JSON input.
// Device routes: Bearer alnd_ only; any Origin header (a browser) or Cookie header is refused.
// Web routes: the Better Auth session cookie only; any Authorization header is refused.

export interface WebPrincipal {
  kind: "web";
  user: UserRef;
  emailVerified: boolean;
  /** When this Better Auth session was created, that is, when the person signed in. */
  signedInAt: Date;
}
export type Principal = DevicePrincipal | WebPrincipal;

type Params = Record<string, string>;
type Handler<P extends Params> = (req: Request, params: P) => Promise<unknown>;

const SAFE_REQ_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const STATIC_ROUTE_SEGMENTS = new Set([
  "api", "v2", "v3", "oauth", "mcp", "workspaces", "goals", "sessions", "invites", "handoff-invites",
  "requests", "rules", "poll", "health", "me", "devices", "teams", "pods", "budgets", "spend", "relay",
  "directory", "account", "approval-key", "confirm", "accept", "upload", "claim", "stream", "activity",
  "excerpts", "analysis", "findings", "directives", "receipts", "epochs", "steering", "stamps", "asks", "alignments", "questions", "answer", "withdraw",
  "changes", "change-requests", "evidence", "readings", "expectations", "outcomes", "reallocations",
  "data-sharing", "launch-policy", "access-requests", "self", "work-signals", "model-check", "command-reading", "approve",
  "apps", "members", "audit", "home", "passkeys", "sign-out-everywhere", "restore", "deleted", "token",
  "authorize", "refresh",
]);

function safeRoutePath(req?: Request): string | undefined {
  if (!req) return undefined;
  try {
    return new URL(req.url).pathname
      .split("/")
      .map((seg) => (!seg || STATIC_ROUTE_SEGMENTS.has(seg) ? seg : ":id"))
      .join("/");
  } catch {
    return undefined;
  }
}

function safeRequestId(req?: Request): string {
  const raw = req?.headers.get("fly-request-id") ?? req?.headers.get("x-request-id");
  return raw && SAFE_REQ_ID_RE.test(raw) ? raw : randomUUID();
}

/** Hosted logs carry no secrets or PII: an error's message can quote a body or a token, so it is never logged, only the
 *  parts lib/v2/error-log.ts keeps (name, code, built file and line) with the request id, the route's shape and the build. */
function logServerError(e: unknown, req?: Request) {
  const meta = JSON.stringify({ requestId: safeRequestId(req), method: req?.method, route: safeRoutePath(req), ...safeError(e), commit: buildCommit() });
  if (config().hosted) console.error("Server error:", meta);
  else console.error("Server error:", meta, e);
}

/** Wrap a v2 route: waits for the database, maps errors, logs safe structured diagnostics on 500s. */
export function route<P extends Params = Params>(fn: Handler<P>) {
  return async (req: Request, ctx: { params: Promise<P> }): Promise<Response> => {
    await connection();
    try {
      await ready();
      const out = await fn(req, await ctx.params);
      return out instanceof Response ? out : Response.json(out);
    } catch (e) {
      if (e instanceof V2Error) {
        // A limit that says how long to wait (`retry_after`, seconds) also sends it as Retry-After.
        const wait = e.status === 429 && typeof e.extra?.retry_after === "number" ? { "retry-after": String(e.extra.retry_after) } : undefined;
        return Response.json({ ...(e.extra ?? {}), error: e.code, message: e.message }, { status: e.status, headers: wait });
      }
      if (e instanceof HttpError) return Response.json({ error: "bad_request", message: e.message }, { status: e.status });
      logServerError(e, req);
      return Response.json({ error: "server_error", message: "Server error" }, { status: 500 });
    }
  };
}

/** Wrap a non-/api/v2 JSON route (such as /api/oauth/approve) using HttpError wire format. */
export async function handle(fn: () => Promise<unknown>) {
  try {
    const out = await fn();
    return out instanceof Response ? out : Response.json(out);
  } catch (e) {
    if (e instanceof HttpError) return Response.json(e.code ? { error: e.message, code: e.code } : { error: e.message }, { status: e.status });
    logServerError(e);
    return Response.json({ error: "Server error" }, { status: 500 });
  }
}

export const noContent = () => new Response(null, { status: 204 });

export const bearerOf = (req: Request) => {
  const h = req.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : "";
};

/** Device routes refuse browsers: any Origin header, and any Cookie header. */
export function rejectBrowser(req: Request) {
  if (req.headers.get("origin") !== null) throw new V2Error(403, "browser_not_allowed", "Device routes do not accept browser requests");
  if (req.headers.get("cookie") !== null) throw new V2Error(403, "cookies_not_allowed", "Device routes do not accept cookies");
}

/** Device credential. 401 invalid_token for a missing, unknown, expired or revoked token. */
export async function deviceAuth(req: Request): Promise<DevicePrincipal> {
  rejectBrowser(req);
  const t = bearerOf(req);
  const p = t ? await deviceFromAccessToken(t) : null;
  if (!p) throw new V2Error(401, "invalid_token", "Sign in again with align login");
  return p;
}

/** Browser credential (Better Auth session cookie). */
export async function webAuth(req: Request): Promise<WebPrincipal> {
  if (req.headers.get("authorization") !== null) throw new V2Error(403, "bearer_not_allowed", "Web routes do not accept device tokens");
  const s = await getAuth().api.getSession({ headers: req.headers });
  if (!s?.user) throw new V2Error(401, "unauthorized", "Sign in first");
  const u = userById(s.user.id);
  if (!u) throw new V2Error(401, "unauthorized", "Sign in first");
  return { kind: "web", user: { id: u.id, name: u.name, email: u.email }, emailVerified: u.emailVerified, signedInAt: new Date(s.session.createdAt) };
}

export { isRecentSignIn };

/** A sensitive action needs a sign-in from the last 15 minutes: else 403 reauth_required, and the page asks the
 *  person to sign in again and brings them back. Guarded: approving a device and an MCP app (/oauth/authorize),
 *  member role changes (ownership included), owner invites, letting members invite people from outside, removing another member, deleting and restoring a
 *  workspace, deleting your account, deleting a passkey and signing out everywhere here; adding a passkey and linking an account in lib/v2/auth.ts. `what`
 *  names the action ("change a role"); without it the message is about approving. */
export function requireRecentSignIn(p: WebPrincipal, what?: string) {
  if (!isRecentSignIn(p.signedInAt)) {
    throw new V2Error(403, "reauth_required", what ? reauthMessage(what) : "Sign in again to approve. Approving needs a sign-in from the last 15 minutes.");
  }
}

/** Routes open to both: an Authorization header means the device path (with its refusals), else the cookie. */
export async function eitherAuth(req: Request): Promise<Principal> {
  return req.headers.get("authorization") !== null ? deviceAuth(req) : webAuth(req);
}

/** Host header names a loopback address (any port). A DNS-rebound page reaches us under its own name, so anything else is refused. */
function loopbackHost(host: string | null): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return ["localhost", "127.0.0.1", "[::1]"].includes(name.toLowerCase());
}

/** Hosted: Origin is required and must be exactly https://<Host> for an allowed host. Local: an Origin, when sent, must match Host. */
function originMatchesHost(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (config().hosted) {
    const host = req.headers.get("host")?.toLowerCase();
    return Boolean(origin && host && hostAllowed(host) && origin.toLowerCase() === `https://${host}`);
  }
  if (origin === null) return true;
  let host: string | null = null;
  try {
    host = new URL(origin).host;
  } catch {}
  return Boolean(host && host === req.headers.get("host"));
}

/** CSRF for cookie writes: a browser always sends Origin on these, and it must be this server's own host.
 *  Hosted: Origin is required and must be exactly https://<Host>, so an http:// page or
 *  another port can't write. Local: an Origin, when sent, must match Host; scripts send none.
 *  Fetch metadata, when sent, must say same-origin. */
export function requireSameSite(req: Request) {
  if (!originMatchesHost(req)) throw new V2Error(403, "cross_site", "This request came from another site");
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") throw new V2Error(403, "cross_site", "This request came from another site");
}

/** The cookie path for a read that records something (a question's owner was shown it). A browser sends no Origin on a
 *  same-origin GET, so only fetch metadata is checked: a page on another site can't make the read happen. */
export async function webRead(req: Request): Promise<WebPrincipal> {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") throw new V2Error(403, "cross_site", "This request came from another site");
  return webAuth(req);
}

/** CSRF guard for non-/api/v2 cookie-authenticated JSON writes: requires application/json, loopback (or hosted allowlisted) Host, and same-origin Origin. */
export function requireJson(req: Request) {
  const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "Send this as application/json");
  if (config().hosted) {
    if (!hostAllowed(req.headers.get("host"))) throw new HttpError(403, "This request came from another site");
  } else if (!loopbackHost(req.headers.get("host"))) {
    throw new HttpError(403, "This request must come from this machine");
  }
  if (!originMatchesHost(req)) throw new HttpError(403, "This request came from another site");
}

/** The cookie path for a write: same-site check, then session (a cross-site write is refused before any session read). */
export async function webWrite(req: Request): Promise<WebPrincipal> {
  requireSameSite(req);
  return webAuth(req);
}

/** A write open to both credentials. No Authorization header means the cookie path, so it gets the same-site check first. */
export async function eitherWrite(req: Request): Promise<Principal> {
  if (req.headers.get("authorization") === null) requireSameSite(req);
  return eitherAuth(req);
}

/** Path segments that can't be ids are simply not found. */
export function idParam(v: string | undefined, re: RegExp): string {
  if (!v || !re.test(v)) throw new V2Error(404, "not_found", "Not found");
  return v;
}

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

function rejectReserved(v: unknown, onReserved: (key: string, at: string) => never, at = "body"): void {
  if (Array.isArray(v)) return v.forEach((x, i) => rejectReserved(x, onReserved, `${at}[${i}]`));
  if (v && typeof v === "object")
    for (const k of Object.keys(v)) {
      if (RESERVED.has(k)) onReserved(k, at);
      rejectReserved((v as Record<string, unknown>)[k], onReserved, `${at}.${k}`);
    }
}

async function readCappedText(req: Request, max: number, onTooLarge: () => never): Promise<string> {
  if (Number(req.headers.get("content-length") || 0) > max) onTooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        onTooLarge();
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function parseJsonObject(
  text: string,
  onInvalidJson: () => never,
  onNotObject: () => never,
  onReserved: (key: string, at: string) => never,
): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    onInvalidJson();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) onNotObject();
  rejectReserved(raw, onReserved);
  return raw as Record<string, unknown>;
}

/** JSON object body, at most `max` bytes (413), application/json only (415). An empty body is {}. */
export async function readJson(req: Request, max = 64 * 1024): Promise<Body> {
  const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const text = await readCappedText(req, max, () => {
    throw new V2Error(413, "too_large", "This request is too large");
  });
  if (!text) return {};
  if (type !== "application/json") throw new V2Error(415, "unsupported_media_type", "Send this as application/json");
  return parseJsonObject(
    text,
    () => {
      throw badRequest("Send valid JSON");
    },
    () => {
      throw badRequest("Send a JSON object");
    },
    (k) => {
      throw badRequest(`"${k}" is not allowed as a field name`);
    },
  ) as Body;
}

/** Read at most `max` bytes (413 beyond that) and parse a JSON object (400 if invalid or reserved key) using HttpError. An empty body is {}. */
export async function cappedJson<T = Record<string, unknown>>(req: Request, max = 64 * 1024, tooLarge = "This request is too large"): Promise<T> {
  const text = await readCappedText(req, max, () => {
    throw new HttpError(413, tooLarge);
  });
  if (!text) return {} as T;
  return parseJsonObject(
    text,
    () => {
      throw new HttpError(400, "Send valid JSON");
    },
    () => {
      throw new HttpError(400, "Send a JSON object");
    },
    (k, at) => {
      throw new HttpError(400, `“${k}” is not allowed as a field name (at ${at})`);
    },
  ) as T;
}

/** This server's origin for links shown to the user (the device verification URI). */
export function originOf(req: Request): string {
  const pub = publicOrigin();
  if (pub) return pub;
  return `http://${req.headers.get("host") || "127.0.0.1"}`;
}

/** The client key for limits: trusted proxy IP header when hosted (default Fly-Client-IP; IPv6 keyed by /64), else one local key. */
export function clientKey(req: Request): string {
  return config().hosted ? `ip:${clientNet(req.headers.get(trustedIpHeader()) ?? "unknown")}` : "local";
}
