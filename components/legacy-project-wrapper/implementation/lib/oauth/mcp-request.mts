import type { AuthInfo } from "@modelcontextprotocol/server";

/** Non-browser MCP requests carry no Origin (including the empty and literal null values). */
export const mcpOriginAllowed = (headers: Headers) => !headers.has("origin");

/** Pass verified identity and scopes, not the bearer credential, to the Streamable HTTP handler. */
export function withoutMcpBearer(req: Request, auth?: AuthInfo): Request {
  const headers = new Headers(req.headers);
  headers.delete("authorization");
  const next = new Request(req, { headers });
  // AuthInfo requires a token string; the pinned adapter uses verified scopes and identity, not that field.
  return Object.assign(next, { auth: auth && { ...auth, token: "" } });
}
