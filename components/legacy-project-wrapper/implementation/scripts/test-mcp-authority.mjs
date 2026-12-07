// Pure tests against loopback-shaped fixtures; no listening sockets or remote calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import {
  accessAudienceMatches, authServerMetadata, mcpAuthority, protectedResourceMetadata, PRM_PATH, resourceIndicatorsMatch,
} from "../lib/oauth/mcp-authority.mts";
import { mcpOriginAllowed, withoutMcpBearer } from "../lib/oauth/mcp-request.mts";

const localHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const hostedHosts = new Set(["align.test", "alias.align.test"]);

test("Host-based authority preserves scheme, allowlisted aliases, and the exact existing audience spelling", () => {
  for (const [host, hosted, expected] of [
    ["LOCALHOST:3100", false, "http://localhost:3100"],
    ["127.0.0.1:3100", false, "http://127.0.0.1:3100"],
    ["[::1]:3100", false, "http://[::1]:3100"],
    ["ALIGN.test:443", true, "https://align.test:443"],
    ["alias.align.test", true, "https://alias.align.test"],
  ]) {
    const authority = mcpAuthority(host, hosted, hosted ? hostedHosts : localHosts);
    assert.deepEqual(authority, { valid: true, origin: expected, resource: `${expected}/api/mcp` });
  }
});

test("missing, unlisted and malformed hosts produce only discovery's inert authority", () => {
  for (const host of [null, "other.test", "localhost:65536", "[::12345]", "localhost:3100, localhost:3101", "invalid.invalid"]) {
    const authority = mcpAuthority(host, false, localHosts);
    assert.deepEqual(authority, { valid: false, origin: "http://invalid.invalid", resource: "http://invalid.invalid/api/mcp" });
  }
  assert.equal(mcpAuthority("localhost", true, hostedHosts).valid, false);
  assert.equal(mcpAuthority("align.test", false, localHosts).valid, false);
});

test("access audiences must identify the exact resource under a valid issuer", () => {
  const current = mcpAuthority("localhost:3100", false, localHosts);
  assert.equal(accessAudienceMatches(current.resource, current), true);
  for (const audience of [undefined, [current.resource], `${current.resource}/`, "http://127.0.0.1:3100/api/mcp", "https://localhost:3100/api/mcp"]) {
    assert.equal(accessAudienceMatches(audience, current), false);
  }
  const unresolved = mcpAuthority(null, false, localHosts);
  assert.equal(accessAudienceMatches(unresolved.resource, unresolved), false);
});

test("OAuth resource indicators allow omission and one exact value only", () => {
  const { resource } = mcpAuthority("localhost:3100", false, localHosts);
  for (const requested of [[], [resource], [`${resource}/`]]) {
    assert.equal(resourceIndicatorsMatch(requested, resource), true);
  }
  for (const requested of [[""], [resource, resource], [`${resource}?test=1`], ["http://localhost:3101/api/mcp"], ["https://localhost:3100/api/mcp"]]) {
    assert.equal(resourceIndicatorsMatch(requested, resource), false);
  }
});

test("an unauthenticated challenge points to discovery for the same resource and issuer", async () => {
  const authority = mcpAuthority("localhost:3100", false, localHosts);
  const req = new Request(`${authority.origin}/api/mcp`, { headers: { "x-forwarded-host": "127.0.0.1:3101" } });
  const handler = withMcpAuth(() => assert.fail("unexpected MCP dispatch"), () => undefined, {
    required: true, requiredScopes: ["goals:read"], resourceMetadataPath: PRM_PATH, resourceUrl: authority.origin,
  });
  const response = await handler(req);
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /scope="goals:read"/);
  const challenge = response.headers.get("www-authenticate").match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(challenge, `${authority.origin}${PRM_PATH}`);
  const resource = protectedResourceMetadata(authority);
  const issuer = authServerMetadata(authority);
  assert.deepEqual(resource.authorization_servers, [issuer.issuer]);
  assert.equal(resource.resource, `${issuer.issuer}/api/mcp`);
  assert.deepEqual(resource.scopes_supported, ["goals:read", "changes:evidence"]);
  assert.deepEqual(issuer.scopes_supported, resource.scopes_supported);
});

test("MCP admits no browser Origin, even its own, empty or null", () => {
  assert.equal(mcpOriginAllowed(new Headers()), true);
  for (const origin of ["", "null", "http://localhost:3100", "https://align.test"]) {
    assert.equal(mcpOriginAllowed(new Headers({ origin })), false);
  }
});

test("credential removal preserves scopes and SDK initialize without giving the handler a bearer", async () => {
  const fixture = "test-credential";
  const sdk = createMcpHandler(() => {}, { serverInfo: { name: "test", version: "1.0.0" } });
  const requiredScopes = ["goals:read"];
  const req = new Request("http://localhost:3100/api/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${fixture}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" },
    } }),
  });
  const handle = withMcpAuth((authenticated) => {
    const safe = withoutMcpBearer(authenticated, authenticated.auth);
    assert.equal(safe.headers.get("authorization"), null);
    assert.equal(safe.auth.token, "");
    assert.equal(safe.auth.clientId, "fixture-client");
    assert.deepEqual(safe.auth.scopes, requiredScopes);
    return sdk(safe);
  }, (_raw, bearer) => {
    assert.equal(bearer, fixture);
    return { token: fixture, clientId: "fixture-client", scopes: requiredScopes };
  }, { required: true, requiredScopes });
  const wrapped = new Proxy(req, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const response = await handle(wrapped);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /"serverInfo"\s*:\s*\{\s*"name"\s*:\s*"test"/);
  assert.equal(text.includes(fixture), false);
});
