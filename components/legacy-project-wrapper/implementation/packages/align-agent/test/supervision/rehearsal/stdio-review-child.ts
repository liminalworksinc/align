import { Buffer } from "node:buffer";
import { controls, createStdioReviewFixture, scenarios } from "./stdio-review-fixture.ts";

// A test-runner child, not a CLI or a registerable server. The one closed profile
// uses real JSON-RPC frames but deliberately isn't a reusable MCP implementation.
const scenario = scenarios.find(option => option === process.argv[2]);
if (!process.connected || !process.send || process.argv.length !== 3 || !scenario) {
  throw new Error("The stdio rehearsal requires its private test runner");
}
const fixture = createStdioReviewFixture(scenario);
const protocolVersion = "2025-06-18";
const maxFrameBytes = 4_096;
const maxFrames = 48;
let phase: "new" | "initialize_returned" | "ready" = "new";

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return value as Record<string, unknown>;
  }
}

// This IPC handler is not reachable through the JSON-RPC parser or its methods.
process.on("message", (message: unknown) => {
  const command = controls.find(option => option === message);
  process.send!({ control: command ?? null, result: command ? fixture.control(command) : false });
});

async function send(value: object): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`, error => error ? reject(error) : resolve());
  });
}

async function receive(frame: Buffer) {
  let request: Record<string, unknown> | undefined;
  try { request = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame))); }
  catch { return send({ id: null, error: { code: -32700, message: "Parse error" } }); }
  if (request?.jsonrpc !== "2.0" || typeof request.method !== "string" ||
      Object.keys(request).some(key => !["jsonrpc", "id", "method", "params"].includes(key))) {
    return send({ id: null, error: { code: -32600, message: "Invalid request" } });
  }
  const { id, method } = request;
  const params = object(request.params);
  if (!Object.hasOwn(request, "id")) {
    if (method === "notifications/initialized" && phase === "initialize_returned" && request.params === undefined) phase = "ready";
    return; // Notifications cannot act as tool calls or fixture decisions.
  }
  if (!Number.isSafeInteger(id)) return send({ id: null, error: { code: -32600, message: "Invalid request" } });
  const error = (code: number, message: string) => send({ id, error: { code, message } });
  const result = (value: unknown) => send({ id, result: value });
  if (method === "initialize") {
    if (phase !== "new") return error(-32600, "Already initialized");
    const clientInfo = object(params?.clientInfo);
    if (params?.protocolVersion !== protocolVersion || !object(params.capabilities) ||
        typeof clientInfo?.name !== "string" || typeof clientInfo?.version !== "string") {
      return error(-32602, "Unsupported fixture initialization");
    }
    phase = "initialize_returned";
    return result({ protocolVersion, serverInfo: { name: "align-stdio-review-rehearsal", version: "0.0.0" }, capabilities: { tools: {} } });
  }
  if (phase !== "ready") return error(-32002, "Fixture not initialized");
  if (method === "tools/list" && (request.params === undefined || (params && Object.keys(params).length === 0))) {
    return result(fixture.listTools());
  }
  if (method === "tools/call") {
    if (typeof params?.name !== "string" || Object.keys(params).some(key => key !== "name" && key !== "arguments")) {
      return error(-32602, "Invalid tool parameters");
    }
    return result(await fixture.callTool(params.name, params.arguments));
  }
  return error(-32601, "Method not found");
}

try {
  let pending = Buffer.alloc(0);
  let frames = 0;
  for await (const chunk of process.stdin) {
    if (Buffer.byteLength(chunk) > maxFrameBytes * maxFrames) throw new Error("Fixture input limit");
    pending = Buffer.concat([pending, Buffer.from(chunk)]);
    for (let newline = pending.indexOf(10); newline !== -1; newline = pending.indexOf(10)) {
      if (newline > maxFrameBytes || ++frames > maxFrames) throw new Error("Fixture input limit");
      const frame = pending.subarray(0, newline);
      pending = pending.subarray(newline + 1);
      await receive(frame);
    }
    if (pending.byteLength > maxFrameBytes) throw new Error("Fixture input limit");
  }
  if (pending.byteLength) throw new Error("Incomplete fixture frame");
} finally {
  if (process.connected) process.disconnect?.();
}
