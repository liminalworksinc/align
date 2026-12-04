import { Agent, createServer, request } from "node:http";
import type { Server } from "node:http";
import type { KeyObject } from "node:crypto";
import { fields } from "../policy/fixture-fields.ts";
import { int, isFixtureId, LocalReviewLeases } from "../lease/local-lease.ts";
import type { LocalDecision, SendState, TurnBudget } from "../lease/local-lease.ts";
import { exactUtf8, isOriginPreview } from "../redaction/origin-redact.ts";
import type { OriginPreview } from "../redaction/origin-redact.ts";
import { candidateGrantId, checkExactGrant } from "./grant-issuer.ts";
import type { ResultClaim } from "./grant-issuer.ts";

const host = "127.0.0.1";
const path = "/v1/responses";
const maxBody = 16_384;
const issuerAudience = "fixture-openai-loopback-broker-v1";
const localAudience = "fixture-private-local-result-v1";
export const loopbackGrantAudiences = Object.freeze({ dispatch: issuerAudience, localResult: localAudience });
const syntheticOutput = "fixture review: blue square";
const mockResponse = JSON.stringify({ object: "response", status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: syntheticOutput }] }] });

export type MockOutcome = "complete" | "tool_item" | "redirect" | "disconnect";
export interface OwnedOpenAIMock {
  close(): Promise<void>;
  /** Local test evidence only, never part of a harness-facing receipt. */
  evidence(): Readonly<{ requests: number; exact: ReturnType<typeof exactUtf8> | null }>;
}
const owned = new WeakMap<OwnedOpenAIMock, { server: Server; port: number }>();

/**
 * Start only the composition-owned numeric-loopback listener. No caller URL, hosts file, proxy,
 * external transports, credentials or forwarding. The 'redirect' fixture points back to itself.
 */
export async function startOwnedOpenAIMock(outcome: MockOutcome = "complete"): Promise<OwnedOpenAIMock> {
  if (!["complete", "tool_item", "redirect", "disconnect"].includes(outcome)) throw new TypeError("Unknown fixture outcome");
  let requests = 0;
  let exact: ReturnType<typeof exactUtf8> | null = null;
  const server = createServer({ requestTimeout: 2_000, headersTimeout: 2_000 }, (req, res) => {
    req.on("error", () => { res.destroy(); });
    if (req.method !== "POST" || req.url !== path || req.headers["content-type"] !== "application/json" ||
        req.headers.authorization !== undefined) { res.writeHead(400).end(); return; }
    let length = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxBody) { res.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (length > maxBody) return;
      requests++;
      exact = exactUtf8(Buffer.concat(chunks));
      if (outcome === "disconnect") { res.destroy(); return; }
      if (outcome === "redirect") { res.writeHead(307, { location: path }).end(); return; }
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(outcome === "tool_item" ? JSON.stringify({ object: "response", status: "completed",
        output: [{ type: "function_call", name: "fixture-unused" }] }) : mockResponse);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string" || address.address !== host) {
    server.close();
    throw new Error("Owned numeric loopback not available");
  }
  const handle = Object.freeze({ close: () => new Promise<void>((resolve, reject) => {
    owned.delete(handle);
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }), evidence: () => Object.freeze({ requests, exact }) });
  owned.set(handle, { server, port: address.port });
  return handle;
}

function parseLocalText(bytes: Buffer, limit: number): string | null {
  try {
    const response = fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), "object", "status", "output");
    if (!response || response.object !== "response" || response.status !== "completed" ||
        !Array.isArray(response.output) || response.output.length !== 1) return null;
    const item = fields(response.output[0], "type", "role", "content");
    if (!item || item.type !== "message" || item.role !== "assistant" ||
        !Array.isArray(item.content) || item.content.length !== 1) return null;
    const content = fields(item.content[0], "type", "text");
    if (!content || content.type !== "output_text" || typeof content.text !== "string" || !content.text.length ||
        !content.text.isWellFormed() || Buffer.byteLength(content.text) > limit) return null;
    return content.text;
  } catch { return null; }
}

interface TransportResult { readonly send: SendState; readonly text: string | null }
async function postOwned(mock: OwnedOpenAIMock, body: Buffer, outputLimit: number, timeoutMs: number,
  recheck: () => number | null): Promise<TransportResult> {
  const endpoint = owned.get(mock);
  if (!endpoint || !endpoint.server.listening) return { send: "no_send", text: null };
  // Use a private direct HTTP agent, not global fetch/global agent (which could have proxy config).
  const agent = new Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} });
  return new Promise(resolve => {
    let send: SendState = "no_send";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function finish(text: string | null) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      agent.destroy();
      resolve({ send, text });
    }
    try {
      const req = request({ protocol: "http:", hostname: host, port: endpoint.port, path, method: "POST", agent,
        headers: { "content-type": "application/json", "content-length": body.byteLength, connection: "close" } }, res => {
        send = "sent"; // An HTTP response confirms the request reached the mock, even when the result is rejected.
        if (res.statusCode !== 200 || res.headers["content-type"] !== "application/json") { finish(null); return; }
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("error", () => finish(null));
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > maxBody) finish(null);
          else chunks.push(chunk);
        });
        res.on("end", () => finish(res.complete ? parseLocalText(Buffer.concat(chunks), outputLimit) : null));
      });
      req.on("error", () => finish(null));
      req.once("socket", socket => {
        socket.once("connect", () => {
          if (done) return;
          try {
            if (owned.get(mock) !== endpoint || !endpoint.server.listening || socket.remoteAddress !== host ||
                socket.remotePort !== endpoint.port) { finish(null); return; }
            const remaining = recheck();
            if (remaining === null || remaining <= 0) { finish(null); return; }
            clearTimeout(timer);
            timer = setTimeout(() => finish(null), Math.min(remaining, timeoutMs));
            send = "unknown"; // Once handed to HTTP, only a response upgrades this; no retry when uncertain.
            req.end(body);
          } catch { finish(null); }
        });
      });
      timer = setTimeout(() => finish(null), timeoutMs);
    } catch { finish(null); }
  });
}

interface HeldResult { readonly leaseId: string; readonly flight: string; readonly text: string }
export interface LocalMockBrokerPorts {
  readonly dispatchKey: KeyObject;
  readonly localResultKey: KeyObject;
  /** This sink is bound by trusted fixture composition, never chosen or invoked by the harness. */
  readonly privateLocalSink: (text: string) => boolean;
}
export type DispatchStatus = Readonly<{ send: SendState; result: "none" | "awaiting_local_redemption" }>;
const noSend = Object.freeze({ send: "no_send", result: "none" } as const);

/**
 * Disconnected candidate: the only transport is an owned mock, and the only result sink is local.
 * No live registration, provider key, profile, independently proven isolation, or production trust.
 */
export class OpenAILoopbackBroker {
  #leases: LocalReviewLeases;
  #mock: OwnedOpenAIMock;
  #ports: LocalMockBrokerPorts;
  #running = false;
  #held: HeldResult | undefined;
  #holdTimer: ReturnType<typeof setTimeout> | undefined;

  #takeHeld(): HeldResult | undefined {
    clearTimeout(this.#holdTimer);
    this.#holdTimer = undefined;
    const held = this.#held;
    this.#held = undefined;
    return held;
  }

  constructor(leases: LocalReviewLeases, mock: OwnedOpenAIMock, ports: LocalMockBrokerPorts) {
    this.#leases = leases;
    this.#mock = mock;
    this.#ports = Object.freeze({ ...ports });
    const { dispatchKey: d, localResultKey: r } = this.#ports;
    if (!owned.has(mock) || d.type !== "public" || r.type !== "public" || d.asymmetricKeyType !== "ed25519" ||
        r.asymmetricKeyType !== "ed25519" || d.equals(r)) throw new TypeError("Distinct fixture public keys and owned mock required");
  }

  prepareEgress(leaseId: string, preview: OriginPreview): LocalDecision | null {
    return isOriginPreview(preview) ? this.#leases.prepareEgress(leaseId, preview.exact, preview.snapshotDigest) : null;
  }

  async dispatch(leaseId: string, preview: OriginPreview, token: unknown, reservation: TurnBudget): Promise<DispatchStatus> {
    if (this.#running || this.#held || !isOriginPreview(preview) || !isFixtureId(leaseId) || !owned.has(this.#mock)) return noSend;
    const flight = candidateGrantId(token);
    if (!flight || !reservation) return noSend;
    const budget = Object.freeze({ inputBytes: reservation.inputBytes, outputBytes: reservation.outputBytes,
      runtimeMs: reservation.runtimeMs, resourceUnits: reservation.resourceUnits });
    const body = Buffer.from(preview.bodyUtf8, "utf8");
    const exact = exactUtf8(body);
    if (exact.sha256 !== preview.exact.sha256 || exact.byteLength !== preview.exact.byteLength ||
        !int(budget.runtimeMs, 1, 120_000) || body.byteLength > maxBody) return noSend;
    this.#running = true;
    try {
      const validate = (context: NonNullable<ReturnType<LocalReviewLeases["egressContext"]>>, now: number) =>
        checkExactGrant(this.#ports.dispatchKey, token, { kind: "dispatch", audience: issuerAudience, context, budget }, now) === flight;
      if (!this.#leases.reserve(leaseId, flight, exact, preview.snapshotDigest, budget, validate)) return noSend;
      const remaining = this.#leases.mayDispatch(leaseId, flight, validate);
      const outcome = remaining === null ? noSend : await postOwned(this.#mock, body, budget.outputBytes, remaining,
        () => this.#leases.mayDispatch(leaseId, flight, validate));
      const text = "text" in outcome ? outcome.text : null;
      const holdMs = this.#leases.settle(leaseId, flight, outcome.send, text !== null);
      if (holdMs !== null && text !== null) {
        this.#held = Object.freeze({ leaseId, flight, text });
        this.#holdTimer = setTimeout(() => {
          this.#takeHeld();
          this.#leases.discard(leaseId, flight);
        }, holdMs).unref();
        return Object.freeze({ send: "sent", result: "awaiting_local_redemption" });
      }
      return Object.freeze({ send: outcome.send, result: "none" });
    } finally { this.#running = false; }
  }

  /** Privileged origin/issuer seam; the exact result digest and dispatch ID never reach a harness. */
  localResultClaim(leaseId: string): ResultClaim | null {
    const h = this.#held;
    if (!h || h.leaseId !== leaseId) return null;
    const c = this.#leases.localResultContext(leaseId, h.flight);
    if (!c) {
      this.#takeHeld();
      this.#leases.discard(leaseId, h.flight);
      return null;
    }
    return Object.freeze({ kind: "local_result", audience: localAudience, context: c, flight: h.flight, result: exactUtf8(h.text) });
  }

  useLocalResult(leaseId: string, token: unknown): boolean {
    const held = this.#held;
    if (!held || held.leaseId !== leaseId) return false;
    this.#takeHeld();
    const redemptionId = candidateGrantId(token);
    if (!redemptionId) { this.#leases.discard(leaseId, held.flight); return false; }
    const result = exactUtf8(held.text);
    if (!this.#leases.redeem(leaseId, held.flight, redemptionId, (context, now) =>
      checkExactGrant(this.#ports.localResultKey, token, { kind: "local_result", audience: localAudience,
        context, flight: held.flight, result }, now) === redemptionId)) return false;
    // Consumption is not refunded if the privately bound sink fails. There is no return to a caller.
    try { return this.#ports.privateLocalSink(held.text) === true; } catch { return false; }
  }

  concludeLocalReview(leaseId: string): boolean {
    if (this.#held?.leaseId === leaseId) this.#takeHeld();
    return this.#leases.end(leaseId);
  }

  /** Cloud return is not implemented, including for a successful local result. */
  useCloudResult(): false { return false; }

  status(leaseId: string): ReturnType<LocalReviewLeases["status"]> { return this.#leases.status(leaseId); }
}
