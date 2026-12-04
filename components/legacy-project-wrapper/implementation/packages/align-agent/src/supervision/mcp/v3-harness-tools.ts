import type { Readable, Writable } from "node:stream";
import { TextDecoder } from "node:util";
import { createLocalReviewSession, type LocalReviewStatusPorts } from "../harness/local-review-session.ts";
import { localV3HarnessToolsListResult, REVIEW_ID_PATTERN } from "./local-v3-listed.ts";

export const V3_HARNESS_FRAME_BYTES = 4096;
export const V3_HARNESS_FRAME_LIMIT = 128;
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const REVIEW_ID = new RegExp(REVIEW_ID_PATTERN, "u");
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
const has = (value: object, key: string) => Object.hasOwn(value, key);
type RpcId = string | number | null;
const error = (id: RpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const result = (id: RpcId, value: unknown) => ({ jsonrpc: "2.0", id, result: value });
function toolResult(content: object, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(content) }], ...(isError ? { isError: true } : { structuredContent: content }) };
}

function createHandler(ports: LocalReviewStatusPorts) {
  const session = createLocalReviewSession(ports);
  let lifecycle: "new" | "initializing" | "ready" = "new";
  return (message: unknown) => {
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
        !only(message, ["jsonrpc", "id", "method", "params"])) return error(null, -32600, "invalid request");
    const { id, params, method } = message;
    if (!has(message, "id")) {
      if (method === "notifications/initialized" && lifecycle === "initializing" &&
          (params === undefined || (object(params) && only(params, [])))) lifecycle = "ready";
      return null; // Never execute tools on notifications.
    }
    if (!((typeof id === "string" && id.length <= 64) || (typeof id === "number" && Number.isSafeInteger(id)))) {
      return error(null, -32600, "invalid request ID");
    }
    if (method === "initialize") {
      if (lifecycle !== "new" || !object(params) || typeof params.protocolVersion !== "string" ||
          !object(params.capabilities) || !object(params.clientInfo) ||
          typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
        return error(id, -32602, "invalid initialization");
      }
      lifecycle = "initializing";
      return result(id, { protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: "align-v3-synthetic-review", version: "0.1.0" } });
    }
    if (method === "ping") return result(id, {});
    if (lifecycle !== "ready") return error(id, -32002, "not initialized");
    if (method === "tools/list") {
      if (params !== undefined && (!object(params) || !only(params, []))) return error(id, -32602, "invalid list parameters");
      return result(id, localV3HarnessToolsListResult());
    }
    if (method !== "tools/call") return error(id, -32601, "method unavailable");
    if (!object(params) || !only(params, ["name", "arguments"]) || typeof params.name !== "string") {
      return error(id, -32602, "invalid tool parameters");
    }
    const args = has(params, "arguments") ? params.arguments : {};
    const refused = (code: string) => result(id, toolResult({ error: code }, true));
    if (params.name === "align_review_prepare") {
      if (!object(args) || !only(args, [])) return refused("invalid_arguments");
      return result(id, toolResult(session.prepare()));
    }
    if (params.name === "align_review_poll") {
      if (!object(args) || !only(args, ["review_id"]) || typeof args.review_id !== "string" ||
          args.review_id.length !== 36 || !REVIEW_ID.test(args.review_id)) return refused("invalid_arguments");
      const status = session.poll(args.review_id);
      return status ? result(id, toolResult(status)) : refused("draft_unavailable");
    }
    return refused("tool_unavailable");
  };
}

/** Explicit stdio-only composition seam, not a command/registration. A flag alone exposes nothing.
 * The injected capabilities are read-only local projections for a synthetic run (no live mode). */
export async function serveV3HarnessStdio(
  input: Readable, output: Writable, options?: { optIn?: boolean; syntheticStatusPorts?: LocalReviewStatusPorts },
): Promise<"disabled" | "eof" | "frame_rejected" | "frame_limit"> {
  const ports = options?.syntheticStatusPorts;
  if (options?.optIn !== true || !ports ||
      !([ports.verifier, ports.lease, ports.issuer, ports.broker, ports.relay].every((port) => typeof port === "function"))) return "disabled";
  const handle = createHandler(ports);
  const frame = Buffer.alloc(V3_HARNESS_FRAME_BYTES);
  const decode = new TextDecoder("utf-8", { fatal: true });
  let used = 0;
  let seen = 0;
  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) return "frame_rejected";
    for (const byte of chunk) {
      if (seen === V3_HARNESS_FRAME_LIMIT) return "frame_limit";
      if (byte !== 10) {
        if (used === frame.length) return "frame_rejected";
        frame[used++] = byte;
        continue;
      }
      seen++;
      let response;
      let parsed: unknown;
      try {
        parsed = JSON.parse(decode.decode(frame.subarray(0, used)));
      } catch {
        response = error(null, -32700, "invalid JSON frame");
      }
      used = 0;
      if (!response) response = handle(parsed);
      if (response) {
        const line = `${JSON.stringify(response)}\n`;
        await new Promise<void>((resolve, reject) => output.write(line, (err) => err ? reject(err) : resolve()));
      }
    }
  }
  return used === 0 ? "eof" : "frame_rejected";
}
