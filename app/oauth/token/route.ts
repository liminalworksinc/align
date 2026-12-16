import { config } from "@/lib/config";
import { clientKey } from "@/lib/v2/http";
import { authorityOf, exchange, TokenError } from "@/lib/oauth/server";
import { takeOAuthCall } from "@/lib/oauth/limits";
import { ready } from "@/lib/v2/init";

// OAuth token endpoint: authorization_code (PKCE) and refresh_token for public clients. Called by the app's servers
// (Claude, ChatGPT) or its CLI (Claude Code, Codex), never by a page on this site, so there is no cookie and no CSRF.
const headers = { "cache-control": "no-store", pragma: "no-cache" };
const MAX_TOKEN_BODY_BYTES = 8 * 1024;

async function readBoundedText(req: Request, max: number): Promise<string> {
  if (Number(req.headers.get("content-length") || 0) > max) throw new TokenError("invalid_request", "Request too large");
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
      throw new TokenError("invalid_request", "Request too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(req: Request) {
  try {
    const authority = authorityOf(req);
    if (!authority.valid) throw new TokenError("invalid_target", "Use the server’s public address to connect Align.");
    takeOAuthCall(clientKey(req), "token");
    const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const text = await readBoundedText(req, MAX_TOKEN_BODY_BYTES);
    let form: URLSearchParams;
    if (type === "application/x-www-form-urlencoded") form = new URLSearchParams(text);
    else if (type === "application/json") {
      const raw = JSON.parse(text || "{}");
      form = new URLSearchParams(Object.entries(raw && typeof raw === "object" ? raw : {}).map(([k, v]) => [k, String(v)]));
    } else throw new TokenError("invalid_request", "Send application/x-www-form-urlencoded");
    await ready(); // grants live in the v2 database
    return Response.json(await exchange(form, authority), { headers });
  } catch (e) {
    if (e instanceof TokenError) return Response.json({ error: e.error, error_description: e.message }, { status: e.status, headers });
    if (e instanceof SyntaxError) return Response.json({ error: "invalid_request", error_description: "Send valid JSON" }, { status: 400, headers });
    if ((e as { status?: number })?.status === 429) return Response.json({ error: "slow_down", error_description: "Too many requests" }, { status: 429, headers });
    if (config().hosted) console.error("Server error:", (e as Error)?.name ?? "unknown");
    else console.error(e);
    return Response.json({ error: "server_error" }, { status: 500, headers });
  }
}
