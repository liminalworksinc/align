import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { handleMcp } from "../mcp/server.ts";
import type { IngestNote } from "../mcp/tools.ts";
import { isPrivateFileStat } from "../platform/private-file.ts";

export interface AdapterBridge {
  port: number;
  token: string;
  files: string[];
}

export const bridgeFile = (home: string) => path.join(home, "adapter-mcp.json");
export const createAdapterBridge = (port: number): AdapterBridge => ({ port, token: randomBytes(32).toString("hex"), files: [] });
const bridgePath = (bridge: AdapterBridge) => "/" + bridge.token + "/mcp";
export const bridgeUrl = (bridge: AdapterBridge) => "http://127.0.0.1:" + bridge.port + bridgePath(bridge);

export function readAdapterBridge(home: string): AdapterBridge | null {
  const file = bridgeFile(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  // POSIX: a regular file, at most 1 MB, no group or other bits, owned by this user. Windows: type and size (B9).
  if (!isPrivateFileStat(stat, process.platform, 1024 * 1024)) {
    throw new Error("Adapter MCP bridge settings must be a private regular file.");
  }
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as AdapterBridge;
  if (!Number.isInteger(record?.port) || record.port < 1 || record.port > 65535 || typeof record.token !== "string" || !/^[0-9a-f]{64}$/.test(record.token)
      || !Array.isArray(record.files) || !record.files.length || !record.files.every((file) => typeof file === "string" && path.isAbsolute(file))) {
    throw new Error("Adapter MCP bridge settings are invalid.");
  }
  return record;
}

function privateConfig(file: string): boolean {
  return isPrivateFileStat(fs.lstatSync(file, { throwIfNoEntry: false }), process.platform);
}

/** The query that selects the mission profile on the bridge, as `align mission enable` writes it. */
export const BRIDGE_MISSION_QUERY = "?profile=mission";

/**
 * Expose only the restricted MCP endpoint to local HTTP-only adapter clients: exactly /<token>/mcp, or
 * /<token>/mcp?profile=mission for the mission tools. Anything else, another query included, is 404.
 */
export async function listenAdapterBridge(db: Db, home: string, bridge: AdapterBridge, ingestNote: IngestNote | null = null): Promise<http.Server> {
  const accepted = [Buffer.from(bridgePath(bridge)), Buffer.from(bridgePath(bridge) + BRIDGE_MISSION_QUERY)];
  // The two paths differ in length, so at most one can match; each compare is constant-time over the token.
  const pathAccepted = (requested: Buffer): boolean => {
    let ok = false;
    for (const p of accepted) if (requested.length === p.length && timingSafeEqual(requested, p)) ok = true;
    return ok;
  };
  const host = "127.0.0.1:" + bridge.port;
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const requested = Buffer.from(req.url ?? "");
    if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== host || req.headers.origin !== undefined || !pathAccepted(requested)) {
      res.writeHead(404).end();
      return;
    }
    try {
      if (!bridge.files.every(privateConfig)) {
        res.writeHead(403).end();
        return;
      }
      // The URL carries the profile; the path itself was checked above. Still observation mode only.
      await handleMcp(db, home, req, res, new URL(req.url ?? "/", "http://127.0.0.1"), null, true, ingestNote);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bridge.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}
