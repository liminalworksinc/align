import { NextResponse, type NextRequest } from "next/server";
import { isV3LiveRelayOn } from "@/lib/v2/v3-relay-policy.mts";
import { trustedIpHeader } from "@/lib/v2/config";
import { config as alignConfig, hostAllowed, hostName, LOOPBACK, startupProblems } from "@/lib/config";

// Runs before every page and API route (static assets are matched out below).
// `/` serves the public landing page and interactive preview in both modes; the web app lives under /app.
// Mode L (default): every route is for this machine only. A DNS-rebound page reaches the server under its own name, so
// refuse any Host header whose hostname is not loopback (any port). Cross-origin cookie writes are refused by the
// routes themselves (lib/v2/http.ts, lib/http.ts), which see the Origin and the body.
// HOSTED=1: the ALIGN_HOSTS allowlist replaces loopback; then HTTPS is required (X-Forwarded-Proto from Fly's proxy is
// trusted only in this mode) and the request must come through that proxy (Fly-Client-IP). Only the allowlisted paths
// below are served: everything else is 404, so a route added later is closed when hosted until it is listed here.
// The root landing page `/` and the two public trust pages, /privacy and /trust, are exact paths: nothing under them is served.
const HOSTED_ROUTES = /^\/$|^\/app\/h\/[^/]+$|^\/(?:app|api\/v2|api\/mcp|oauth|\.well-known|api\/oauth)(?:\/|$)|^\/(?:privacy|trust)$/;

const text = (status: number, body: string) => new NextResponse(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

// Every page and route this proxy sees, refusals and redirects included: never framed (clickjacking). The sensitive
// pages below set their own headers in next.config.ts, so they are left to that set here (while subpaths get them
// directly here). HSTS only when hosted: in Mode L it would pin 127.0.0.1 to https in the browser.
const HSTS = "max-age=31536000";
const SENSITIVE_PAGES = new Set(["/oauth/authorize", "/app/approval-key", "/app/relay", "/app/inbox"]);
const CONSENT_WS = /^ws_[A-Za-z0-9_-]{1,90}$/;

// Refuse before a partially prerendered shell can commit a 200 status.
// The live relay's two pages, refused while it is switched off or the address is malformed.
function liveRelayPageRefused(request: NextRequest) {
  const p = request.nextUrl.pathname, q = request.nextUrl.searchParams;
  if (p === "/app/relay" || p.startsWith("/app/relay/")) return !isV3LiveRelayOn() || !CONSENT_WS.test(q.get("workspace_id") ?? "");
  if (p === "/app/approval-key" || p.startsWith("/app/approval-key/")) return !isV3LiveRelayOn() || !/^[A-Za-z -]{8,12}$/.test(q.get("code") ?? "");
  if (p === "/app/h" || p.startsWith("/app/h/")) return !isV3LiveRelayOn();
  return false;
}
function secured(res: NextResponse, pathname: string, hosted: boolean): NextResponse {
  res.headers.set("X-Content-Type-Options", "nosniff");
  if (!SENSITIVE_PAGES.has(pathname)) {
    res.headers.set("X-Frame-Options", "DENY");
    res.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    if (
      pathname.startsWith("/app/approval-key/") ||
      pathname.startsWith("/app/relay/") ||
      pathname.startsWith("/app/inbox/") ||
      pathname.startsWith("/app/h/")
    ) {
      res.headers.set("Referrer-Policy", "no-referrer");
      res.headers.set("Cache-Control", "no-store");
    }
  }
  if (hosted) res.headers.set("Strict-Transport-Security", HSTS);
  return res;
}

export function proxy(request: NextRequest) {
  const cfg = alignConfig();
  return secured(route(request, cfg), request.nextUrl.pathname, cfg.hosted);
}

function route(request: NextRequest, cfg: ReturnType<typeof alignConfig>): NextResponse {
  const name = hostName(request.headers.get("host"));
  const p = request.nextUrl.pathname;
  if (!cfg.hosted) {
    if (!name || !LOOPBACK.has(name)) return text(421, "Misdirected request: this server answers to localhost only\n");
    if (liveRelayPageRefused(request)) return text(404, "Not found\n");
    return NextResponse.next();
  }
  // A misconfigured hosted server serves nothing, even if the platform kept the process up after startup refused.
  if (startupProblems().length) return text(503, "This server is not configured yet\n");
  if (!hostAllowed(request.headers.get("host"))) return text(421, "Misdirected request: this server answers to its own host name only\n");
  if (request.headers.get("x-forwarded-proto") !== "https") return NextResponse.json({ error: "Use https" }, { status: 403 });
  // The trusted proxy sets the configured client IP header (default Fly-Client-IP); a request without it did not come through the public proxy.
  if (!request.headers.get(trustedIpHeader())) return NextResponse.json({ error: "Use the public address" }, { status: 403 });
  // /new: a v1 invite link. It leads to sign-in and the creation-code field; v1 never carried the code in the URL (LIM-2473).
  if (p === "/new") return NextResponse.redirect(new URL("/app", `https://${name}`), 307);
  if (!HOSTED_ROUTES.test(p) || liveRelayPageRefused(request)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.next();
}

export const config = {
  // App and API routes; skip Next's static assets and image optimizer, and the favicon.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
