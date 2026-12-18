#!/usr/bin/env node
// `align mcp-stdio`: a thin stdio MCP shim for clients that only speak stdio. Each newline-delimited JSON-RPC message
// is forwarded to align-d's /mcp endpoint in order; responses are written back one per line. Keeps no state of its own.
//
// A coding app starts this program in the folder its session works in. That folder goes along with every message
// (x-align-cwd), so a v3 tool knows which repository is meant without the agent naming one.
import http from "node:http";
import readline from "node:readline";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { endpointName, requestOptions, type Endpoint } from "./endpoint.ts";

function errorFor(line: string, message: string): string | null {
  try {
    const msg = JSON.parse(line);
    const ids = (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.id !== undefined).map((m) => m.id);
    if (!ids.length) return null;
    const out = ids.map((id) => ({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
    return JSON.stringify(Array.isArray(msg) ? out : out[0]);
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
}

/** The header that carries the folder this program was started in. Percent-encoded, because a header is ASCII. */
export const SESSION_CWD_HEADER = "x-align-cwd";
/** The header that carries the harness id configured by `align supervise install` (--harness <id>). */
export const SESSION_HARNESS_HEADER = "x-align-harness";
const MAX_CONCURRENCY = 16;

function sanitizeHarness(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(clean) ? clean : null;
}

export function harnessFromArgv(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--harness" && i + 1 < argv.length) return sanitizeHarness(argv[i + 1]);
    if (arg.startsWith("--harness=")) return sanitizeHarness(arg.slice("--harness=".length));
  }
  return sanitizeHarness(env.ALIGN_MCP_HARNESS);
}

/**
 * The MCP profile this program asks align-d for: "mission" for `--profile mission`, `--profile=mission` or
 * ALIGN_MCP_PROFILE=mission, else null (the default endpoint). The first --profile flag decides; any other value is null.
 */
export function profileFromArgv(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): "mission" | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--profile") return argv[i + 1] === "mission" ? "mission" : null;
    if (arg.startsWith("--profile=")) return arg.slice("--profile=".length) === "mission" ? "mission" : null;
  }
  return env.ALIGN_MCP_PROFILE?.trim() === "mission" ? "mission" : null;
}

/** The align-d path this program posts to: the worker endpoint, the mission profile, or the default endpoint. */
export function mcpRequestPath(worker: boolean, profile: "mission" | null): string {
  return worker ? "/mcp?role=worker" : profile === "mission" ? "/mcp?profile=mission" : "/mcp";
}

function isInitialize(line: string): boolean {
  try {
    const msg = JSON.parse(line);
    const list = Array.isArray(msg) ? msg : [msg];
    return list.some((m) => m && typeof m === "object" && m.method === "initialize");
  } catch {
    return false;
  }
}

export async function runStdio(endpoint: Endpoint, worker = false, cwd: string | null = process.cwd(), harness: string | null = harnessFromArgv(),
  profile: "mission" | null = profileFromArgv()): Promise<void> {
  let session: string | null = null;
  const requestPath = mcpRequestPath(worker, profile === "mission" ? "mission" : null);
  const cleanHarness = sanitizeHarness(harness);
  const token = process.env.ALIGN_MCP_TOKEN?.trim() || null;
  const metaHeaders: Record<string, string> = {
    ...(cwd ? { [SESSION_CWD_HEADER]: encodeURIComponent(cwd) } : {}),
    ...(cleanHarness ? { [SESSION_HARNESS_HEADER]: cleanHarness } : {}),
    ...(token ? { "x-align-token": token } : {}),
  };
  // align_steer answers within about 8 s (a slow wake finishes in the background), but the timeout stays well above the
  // 45 s relay limit so no call is ever cut off while align-d is still working on it.

  function post(body: string): Promise<{ status: number; text: string; sid: string | null }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { ...requestOptions(endpoint), path: requestPath, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...metaHeaders, ...(session ? { "mcp-session-id": session } : {}) }, timeout: 90_000 },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text, sid: (res.headers["mcp-session-id"] as string) ?? null }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(body);
    });
  }

  async function handle(line: string): Promise<void> {
    if (!line.trim()) return;
    try {
      const r = await post(line);
      if (r.status === 404 && session) {
        session = null; // align-d lost the session (restart or purge); the client must re-initialize
      }
      if (r.sid) session = r.sid;
      if (r.status === 202 || !r.text) return;
      process.stdout.write(r.text.trim() + "\n");
    } catch (err) {
      const out = errorFor(line, `Align background service is not reachable at ${endpointName(endpoint)} (${(err as Error).message}); start it with \`align supervise up\``);
      if (out) process.stdout.write(out + "\n");
    }
  }

  // Serialize `initialize` so the MCP session id is established before subsequent calls, then dispatch calls
  // concurrently up to MAX_CONCURRENCY so a long tool call never blocks fast calls on the same stdio stream.
  const rl = readline.createInterface({ input: process.stdin });
  const inFlight = new Set<Promise<void>>();
  const pending: string[] = [];
  let initPromise: Promise<void> | null = null;
  let draining = false;
  let closed = false;
  let doneResolve!: () => void;
  const done = new Promise<void>((resolve) => { doneResolve = resolve; });

  const checkDone = (): void => {
    if (closed && !draining && pending.length === 0 && inFlight.size === 0 && !initPromise) {
      doneResolve();
    }
  };

  const drain = (): void => {
    if (draining) return;
    draining = true;
    try {
      while (pending.length > 0 && !initPromise && inFlight.size < MAX_CONCURRENCY) {
        const line = pending.shift()!;
        if (isInitialize(line)) {
          const p = handle(line).finally(() => {
            inFlight.delete(p);
            if (initPromise === p) initPromise = null;
            drain();
            checkDone();
          });
          initPromise = p;
          inFlight.add(p);
          break;
        }
        const p = handle(line).finally(() => {
          inFlight.delete(p);
          drain();
          checkDone();
        });
        inFlight.add(p);
      }
    } finally {
      draining = false;
    }
    checkDone();
  };

  rl.on("line", (line) => {
    if (!line.trim()) return;
    pending.push(line);
    drain();
  });
  rl.on("close", () => {
    closed = true;
    checkDone();
  });
  await done;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const active = process.env.ALIGN_PORT ? Number(process.env.ALIGN_PORT) : undefined;
  const { layout } = await import("./paths.ts");
  await runStdio(active ?? layout().socket, process.argv.includes("--worker") || process.env.ALIGN_MCP_ROLE === "worker", process.cwd(), harnessFromArgv(), profileFromArgv());
}
