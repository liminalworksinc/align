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

export async function runStdio(endpoint: Endpoint, worker = false, cwd: string | null = process.cwd()): Promise<void> {
  let session: string | null = null;
  const folder: Record<string, string> = cwd ? { [SESSION_CWD_HEADER]: encodeURIComponent(cwd) } : {};
  // align_steer answers within about 8 s (a slow wake finishes in the background), but the timeout stays well above the
  // 45 s relay limit so no call is ever cut off while align-d is still working on it.

  function post(body: string): Promise<{ status: number; text: string; sid: string | null }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { ...requestOptions(endpoint), path: worker ? "/mcp?role=worker" : "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...folder, ...(session ? { "mcp-session-id": session } : {}) }, timeout: 90_000 },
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
      let r = await post(line);
      if (r.status === 404 && session) {
        session = null; // align-d lost the session (restart or purge); the client must re-initialize
      }
      if (r.sid) session = r.sid;
      if (r.status === 202 || !r.text) return;
      process.stdout.write(r.text.trim() + "\n");
    } catch (err) {
      const out = errorFor(line, `align-d is not reachable at ${endpointName(endpoint)} (${(err as Error).message}); start it with \`align supervise up\``);
      if (out) process.stdout.write(out + "\n");
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    chain = chain.then(() => handle(line));
  });
  await new Promise<void>((resolve, reject) => {
    rl.on("close", () => void chain.then(resolve, reject));
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const active = process.env.ALIGN_PORT ? Number(process.env.ALIGN_PORT) : undefined;
  const { layout } = await import("./paths.ts");
  await runStdio(active ?? layout().socket, process.argv.includes("--worker") || process.env.ALIGN_MCP_ROLE === "worker");
}
