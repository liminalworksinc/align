import http from "node:http";
import type { RequestOptions } from "node:http";
import type { Duplex } from "node:stream";
import { connectIpc, IPC_PROOF_CLI_TIMEOUT_MS, isAlignPipe, isPrivateEndpoint } from "./platform/ipc.ts";

// Numeric endpoints are used by the imported TCP test harness. The unified CLI uses a Unix socket in the user's
// private supervision directory on macOS and Linux, and a named pipe on Windows (platform/ipc.ts).
export type Endpoint = number | string;

/**
 * An agent for one Align pipe: every connection it makes has passed the D40 proof (platform/ipc.ts connectIpc) before
 * the HTTP client gets it, so no request bytes reach a peer that did not prove itself. No keep-alive: a connection
 * serves one request and is closed, as `agent: false` does for a socket path.
 */
class ProvingAgent extends http.Agent {
  readonly #pipe: string;
  readonly #proofTimeoutMs: number;
  constructor(pipe: string, proofTimeoutMs: number) {
    super({ keepAlive: false });
    this.#pipe = pipe;
    this.#proofTimeoutMs = proofTimeoutMs;
  }
  createConnection(_options: unknown, callback?: (err: Error | null, stream: Duplex) => void): Duplex | null | undefined {
    connectIpc(this.#pipe, { timeoutMs: this.#proofTimeoutMs }).then(
      (socket) => callback?.(null, socket),
      (err: Error) => callback?.(err, undefined as unknown as Duplex),
    );
    return undefined;
  }
}

/**
 * Whether a string endpoint is a Windows pipe or device name rather than a POSIX socket file: every string endpoint on
 * win32 (there the socket path is always a pipe name, platform/ipc.ts ipcEndpoint), and on any platform a name that
 * starts with two backslashes (\\.\pipe\..., \\?\pipe\..., \\server\pipe\...), which no POSIX socket path does.
 */
function pipeName(endpoint: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" || endpoint.startsWith("\\\\");
}

/**
 * Options that reach align-d at endpoint: a port number goes to 127.0.0.1; a socket path is { socketPath } exactly as
 * before (the request bytes on macOS and Linux do not change); a pipe name (Windows) gets an agent that runs the D40
 * proof first, with o.proofTimeoutMs for it (default IPC_PROOF_CLI_TIMEOUT_MS; hook clients pass ipcProofLimit). That
 * holds for every pipe name, not only Align's own shape: connectIpc refuses any other name (the "unset" name
 * ipcEndpoint gives when the salt is missing or unusable, another program's pipe) with ENOENT before it connects, which
 * every caller reads as "Align is not running here". So a client that skips the isPrivateEndpoint check (mcp-stdio,
 * brief, doctor, v3 health) still never sends a byte to a pipe that did not prove itself. o.platform is for tests.
 * A caller must not override `agent` for a pipe name: `agent: false` would make Node connect without the proof.
 */
export function requestOptions(endpoint: Endpoint, o: { proofTimeoutMs?: number; platform?: NodeJS.Platform } = {}): RequestOptions {
  if (typeof endpoint === "number") return { host: "127.0.0.1", port: endpoint };
  if (isAlignPipe(endpoint) || pipeName(endpoint, o.platform ?? process.platform)) {
    return { socketPath: endpoint, agent: new ProvingAgent(endpoint, o.proofTimeoutMs ?? IPC_PROOF_CLI_TIMEOUT_MS) };
  }
  return { socketPath: endpoint };
}

export function endpointName(endpoint: Endpoint): string {
  return typeof endpoint === "number" ? `127.0.0.1:${endpoint}` : endpoint;
}

/**
 * Whether a hook client may connect to this endpoint: platform/ipc.ts isPrivateEndpoint for this platform (on macOS
 * and Linux a socket owned by this user with no group or other bits, the check this function always made; on Windows
 * Align's exact pipe shape, with the D40 proof run on connect).
 */
export function isPrivateSocket(socketPath: string): boolean {
  return isPrivateEndpoint(socketPath);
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
