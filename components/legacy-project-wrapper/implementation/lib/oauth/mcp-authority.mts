import { isV3RelayEnabled } from "../v2/v3-relay-policy.mts";

export const MCP_PATH = "/api/mcp";
export const PRM_PATH = "/.well-known/oauth-protected-resource/api/mcp";
export const SCOPE = "goals:read";
/** Opt-in: add evidence links to change requests through MCP. */
export const EVIDENCE_SCOPE = "changes:evidence";
export const RELAY_SCOPE = "coordination:relay";
export const supportedScopes = () => [SCOPE, EVIDENCE_SCOPE, ...(isV3RelayEnabled() ? [RELAY_SCOPE] : [])];

// Preserve the lowercased Host spelling, including its port, for existing credential audiences.
const HOST_HEADER = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/;
const NO_ORIGIN = "invalid.invalid"; // RFC 6761; safe for discovery only, never a credential authority.

const resourceFor = (origin: string) => `${origin}${MCP_PATH}`;

export function mcpAuthority(host: string | null, hosted: boolean, allowedHosts: ReadonlySet<string>) {
  const h = (host ?? "").toLowerCase();
  const scheme = hosted ? "https" : "http";
  const origin = `${scheme}://${h}`;
  if (HOST_HEADER.test(h)) {
    try {
      const hostname = h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.split(":")[0];
      new URL(origin); // Validate IPv6 and port range without changing the resource spelling.
      if (hostname !== NO_ORIGIN && allowedHosts.has(hostname)) {
        return { valid: true, origin, resource: resourceFor(origin) } as const;
      }
    } catch {
      // A syntactically delimited authority can still have an invalid port or IPv6 address.
    }
  }
  const refusedOrigin = `${scheme}://${NO_ORIGIN}`;
  return { valid: false, origin: refusedOrigin, resource: resourceFor(refusedOrigin) } as const;
}

export type McpAuthority = ReturnType<typeof mcpAuthority>;

/** Only the exact signed resource (including its origin) identifies this MCP server. */
export const accessAudienceMatches = (audience: unknown, authority: McpAuthority) =>
  authority.valid && audience === authority.resource;

/** An omitted RFC 8707 indicator defaults to this one resource. An explicit one must match. */
export const resourceIndicatorsMatch = (asked: readonly string[], resource: string) =>
  asked.length === 0 || (asked.length === 1 && asked[0].replace(/\/$/, "") === resource);

export function authServerMetadata({ origin }: McpAuthority) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: supportedScopes(),
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata({ origin, resource }: McpAuthority) {
  return {
    resource,
    authorization_servers: [origin],
    scopes_supported: supportedScopes(),
    bearer_methods_supported: ["header"],
    resource_name: "Align",
  };
}
