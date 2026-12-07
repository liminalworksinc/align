import fs from "node:fs";
import type { RequestOptions } from "node:http";

// Numeric endpoints are used by the imported TCP test harness. The unified CLI
// uses a Unix socket in the user's private supervision directory.
export type Endpoint = number | string;

export function requestOptions(endpoint: Endpoint): RequestOptions {
  return typeof endpoint === "number"
    ? { host: "127.0.0.1", port: endpoint }
    : { socketPath: endpoint };
}

export function endpointName(endpoint: Endpoint): string {
  return typeof endpoint === "number" ? `127.0.0.1:${endpoint}` : endpoint;
}

export function isPrivateSocket(socketPath: string): boolean {
  const socket = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  return !!socket?.isSocket() && (uid === undefined || socket.uid === uid) && !(socket.mode & 0o077);
}

/** Only local HTTP servers can be used for OpenCode continuation. */
export function safeWakeUrl(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    const url = new URL(u);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}
