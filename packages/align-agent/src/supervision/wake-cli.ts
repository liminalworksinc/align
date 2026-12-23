import http from "node:http";
import { isPrivateSocket, requestOptions } from "./endpoint.ts";
import type { Receipt } from "./engine/wake.ts";

export async function wakeMessage(socketPath: string, args: string[]): Promise<Receipt> {
  if (args.length !== 1 || !/^m_[a-f0-9]{16}$/.test(args[0])) {
    throw new Error("Usage: align supervise wake <message-id>");
  }
  if (!isPrivateSocket(socketPath)) throw new Error("Start the local supervisor with --wake first.");
  return new Promise<Receipt>((resolve, reject) => {
    const request = http.request({
      ...requestOptions(socketPath), method: "POST", path: "/wake/" + args[0], signal: AbortSignal.timeout(75_000),
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > 64 * 1024) response.destroy(new Error("Wake response exceeded the size limit."));
      });
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("Wake response was interrupted.")));
      response.on("end", () => {
        try {
          const result = JSON.parse(raw);
          if (response.statusCode !== 200) {
            throw new Error(result.error || "Wake request failed.");
          }
          resolve(result as Receipt);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
    request.end();
  });
}

/**
 * Whether the align-d at this private socket passes Align's own messages to sessions on their next turn: its /health
 * `steering` (align supervise up --steering). False when it runs without --steering; null when the socket is not a
 * private one, nothing answers within two seconds, or the answer does not say.
 */
export async function supervisorSteering(socketPath: string): Promise<boolean | null> {
  if (!isPrivateSocket(socketPath)) return null;
  return new Promise<boolean | null>((resolve) => {
    const request = http.request({ ...requestOptions(socketPath), method: "GET", path: "/health", signal: AbortSignal.timeout(2_000) }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > 256 * 1024) response.destroy();
      });
      response.on("error", () => resolve(null));
      response.on("aborted", () => resolve(null));
      response.on("end", () => {
        try {
          const health = JSON.parse(raw) as { steering?: unknown };
          resolve(response.statusCode === 200 && typeof health?.steering === "boolean" ? health.steering : null);
        } catch {
          resolve(null);
        }
      });
    });
    request.on("error", () => resolve(null));
    request.end();
  });
}
