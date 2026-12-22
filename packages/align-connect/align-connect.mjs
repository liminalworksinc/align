#!/usr/bin/env node
// align-connect: a local stdio MCP server that relays to Align's MCP endpoint over HTTP, for apps that run MCP
// servers on this computer (Claude Desktop's claude_desktop_config.json, or any stdio-only client).
// Usage: node align-connect.mjs <align url>      e.g. node align-connect.mjs http://127.0.0.1:3100
//
// No dependencies (Node 20+). It signs in with Align's OAuth server the way Claude Code and Codex do: protected
// resource metadata, authorization server metadata, dynamic registration of a loopback redirect, PKCE S256. The person
// approves in their browser on Align's own page; the code comes back to a one-shot server on 127.0.0.1. Tokens are
// kept in ~/.align/connect/<host>.json (0600) and refreshed when they expire.
// stdout carries only MCP messages; everything else goes to stderr (Claude Desktop writes it to its MCP log).
// ALIGN_CONNECT_NO_BROWSER=1 prints the sign-in URL instead of opening a browser.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const base = (process.argv[2] || process.env.ALIGN_URL || "").replace(/\/+$/, "").replace(/\/api\/mcp$/, "");
let baseUrl = null;
try {
  baseUrl = /^https?:\/\//i.test(base) ? new URL(base) : null;
} catch {}
if (!baseUrl) {
  process.stderr.write("usage: align-connect <align url>, for example https://align.example.com\n");
  process.exit(2);
}
/** https anywhere, or plain http only to this computer: tokens and codes never cross a network unencrypted. */
function safeScheme(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
}
if (!safeScheme(base)) {
  process.stderr.write("align-connect: use https, or http only on localhost, 127.0.0.1 or [::1]\n");
  process.exit(2);
}
const MCP = `${base}/api/mcp`;
const log = (msg) => process.stderr.write(`[align-connect] ${msg}\n`);

// ---- token store ----
const dir = path.join(process.env.ALIGN_HOME || path.join(os.homedir(), ".align"), "connect");
const file = path.join(dir, `${new URL(base).host.replace(/[^a-z0-9.-]/gi, "_")}.json`);
function load() {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
function save(data) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
let store = load();

// ---- OAuth ----
const FETCH_TIMEOUT_MS = 30_000;
async function json(url, init) {
  const r = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${init?.method ?? "GET"} ${url}: ${r.status} ${body.error_description ?? body.error ?? ""}`.trim()), { status: r.status, code: body.error });
  return body;
}

/** Both metadata documents, checked before anything is registered, opened or sent: every endpoint https (or http on
 *  this computer), and the authorization server's issuer exactly the server the resource named. */
async function metadata() {
  const prm = await json(`${base}/.well-known/oauth-protected-resource/api/mcp`);
  const issuer = prm.authorization_servers?.[0];
  if (typeof issuer !== "string" || !issuer) throw new Error("Align did not name an authorization server");
  if (!safeScheme(issuer)) throw new Error(`the authorization server ${issuer} is not https`);
  const as = await json(`${issuer}/.well-known/oauth-authorization-server`);
  if (as.issuer !== issuer) throw new Error(`issuer mismatch: the authorization server says ${JSON.stringify(as.issuer)}, Align named ${issuer}`);
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    if (typeof as[k] !== "string" || !safeScheme(as[k])) throw new Error(`the ${k} ${JSON.stringify(as[k])} is not https`);
  }
  return { resource: prm.resource, as };
}

function openBrowser(url) {
  if (process.env.ALIGN_CONNECT_NO_BROWSER === "1") return log(`sign in here: ${url}`);
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => log(`open this to sign in: ${url}`)).unref();
  log(`opened your browser to sign in to Align (${new URL(url).host})`);
}

/** One sign-in: a loopback server waits for the code, the person approves in the browser, the code becomes tokens. */
async function signIn() {
  const { resource, as } = await metadata();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  let finish;
  const done = new Promise((resolve, reject) => (finish = { resolve, reject }));
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/callback") return res.writeHead(404).end();
    const ok = u.searchParams.get("state") === state && u.searchParams.get("iss") === as.issuer && u.searchParams.get("code");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ok ? "<p>Align is connected. You can close this tab.</p>" : "<p>Align was not connected. Close this tab and try again.</p>");
    if (ok) finish.resolve(u.searchParams.get("code"));
    else finish.reject(new Error(u.searchParams.get("error_description") || u.searchParams.get("error") || "sign-in did not complete"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  try {
    // Registration is per redirect: the port changes on every sign-in.
    const client = await json(as.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Align connector (this computer)", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    });
    const auth = new URL(as.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state, resource, scope: "goals:read" }))
      auth.searchParams.set(k, v);
    openBrowser(auth.toString());
    const timer = setTimeout(() => finish.reject(new Error("sign-in timed out after 5 minutes")), 5 * 60 * 1000);
    const code = await done.finally(() => clearTimeout(timer));
    const tokens = await json(as.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource }),
    });
    store = { client_id: client.client_id, token_endpoint: as.token_endpoint, resource, ...tokenFields(tokens) };
    save(store);
    log("signed in");
  } finally {
    server.close();
  }
}

const tokenFields = (t) => ({ access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (t.expires_in ?? 3600) * 1000 });

/** The token endpoint's own word that the stored sign-in is over (RFC 6749 section 5.2). */
const signInEnded = (e) => (e.status === 400 || e.status === 401) && (e.code === "invalid_grant" || e.code === "invalid_client");

/** True: `store` has a fresh access token. False: there is no sign-in, or the server ended it. Throws, and keeps the
 *  sign-in for the next try, when the server could not be asked or answered anything else (offline, a timeout, 429,
 *  5xx): the app gets "Align is not reachable", not a browser window. */
let refreshing = null;
async function refresh() {
  if (refreshing) return refreshing;
  if (!store.refresh_token) return false;
  // Another app on this computer may have refreshed the same sign-in: a refresh token works once.
  const saved = load();
  if (saved.refresh_token && saved.refresh_token !== store.refresh_token) {
    store = saved;
    if (store.expires_at > Date.now() + 30_000) return true;
  }
  const usedRefreshToken = store.refresh_token;
  refreshing = (async () => {
    try {
      const t = await json(store.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: usedRefreshToken, client_id: store.client_id, resource: store.resource }),
      });
      store = { ...store, ...tokenFields(t) };
      save(store);
      return true;
    } catch (e) {
      if (!signInEnded(e)) throw new Error(`could not refresh the sign-in (${e.message}); it is kept for the next try`);
      // Another app may have spent this refresh token while this one asked: its new sign-in is the good one.
      const other = load();
      if (other.refresh_token && other.refresh_token !== usedRefreshToken) {
        store = other;
        if (store.expires_at > Date.now() + 30_000) return true;
      }
      log(`the sign-in has ended (${e.message}); signing in again`);
      store = {};
      save(store);
      return false;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/** A usable access token: the stored one, a refreshed one, or a new sign-in (one at a time). */
let signing = null;
async function token(force = false) {
  if (!force && store.access_token && store.expires_at > Date.now() + 30_000) return store.access_token;
  if (await refresh()) return store.access_token;
  signing ??= signIn().finally(() => (signing = null));
  await signing;
  return store.access_token;
}

/** Parse the first non-empty SSE event payload, joining multi-line `data:` fields per the SSE specification. */
function parseSseData(text) {
  const events = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n\n");
  for (const block of events) {
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      }
    }
    const payload = dataLines.join("\n").trim();
    if (payload) return payload;
  }
  return "";
}

// ---- relay ----
let protocolVersion = null;
let sessionId = null;

/** POST one JSON-RPC message to Align; returns the JSON-RPC response (JSON or the first SSE data event), or null. */
async function forward(msg, retried = false) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await token()}` };
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const r = await fetch(MCP, { method: "POST", headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (r.status === 401 && !retried) {
    store.expires_at = 0;
    await token(true);
    return forward(msg, true);
  }
  sessionId = r.headers.get("mcp-session-id") ?? sessionId;
  if (r.status === 202 || msg.id === undefined) return null;
  const text = await r.text();
  const type = r.headers.get("content-type") || "";
  const body = type.includes("text/event-stream") ? parseSseData(text) : text;
  try {
    return JSON.parse(body);
  } catch {
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Align answered ${r.status}` } };
  }
}

const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const inFlight = new Set();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return log("ignored a line that is not JSON");
  }
  const work = (async () => {
    try {
      const res = await forward(msg);
      if (msg.method === "initialize" && res?.result?.protocolVersion) protocolVersion = res.result.protocolVersion;
      if (res) out(res);
    } catch (e) {
      log(e.message);
      if (msg.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Align is not reachable: ${e.message}` } });
    }
  })().finally(() => inFlight.delete(work));
  inFlight.add(work);
});
rl.on("close", () => {
  void Promise.allSettled([...inFlight]).finally(() => process.exit(0));
});
log(`relaying to ${MCP}${store.access_token ? " (signed in)" : " (will ask you to sign in)"}`);
