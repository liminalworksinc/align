// The only external send path of the live v3 path. Direct node:https (and node:http strictly for verified loopback)
// with zero proxy env inheritance, connect-time DNS SSRF/rebinding guard, and atomic post-TLS beforeWrite receipt gate.
// The send state starts at no_send, becomes unknown the moment the body is handed to the socket, and only an HTTP
// response upgrades it to sent. Nothing here retries, follows a redirect, logs, or surfaces an error object.
import dns from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import http from "node:http";
import type { ClientRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { RequestOptions as HttpsRequestOptions } from "node:https";
import net from "node:net";
import { TLSSocket } from "node:tls";
import { keyFingerprint, OPENAI_HOST, OPENAI_PATH } from "./config.ts";
import {
  classifyIp,
  destinationPort,
  destinationScheme,
  isIpAllowedForTarget,
  isLoopbackHostname,
  KEY_SHAPE,
  LOCAL_NO_KEY_ID,
} from "./provider.ts";
import type { ReviewProvider } from "./provider.ts";
import { createOpenAIProvider } from "./providers/openai.ts";
import type { SendState, Transport, TransportResult } from "./types.ts";

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Connecting and the TLS handshake take a few seconds at most. The rest of a send's wait is for the answer. */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
/**
 * How long one address gets to connect before the next one is tried. Node's default is a fraction of a second and it
 * drops the attempt it was waiting on, so a slow network or a busy machine fails every address in turn while each was
 * about to connect. Five seconds outlasts two resends of a lost first packet. The connect deadline above still ends it.
 */
const CONNECT_ATTEMPT_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;
type PostOptions = Parameters<Transport["post"]>[1];

export type LookupFunction = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

export interface HttpsTransportOptions {
  /** Called at send time, inside the transport only. Null means no key is configured. */
  readonly readKey: () => string | null;
  /** Tests only: connect to a local TLS server. Production callers never set this. */
  readonly testEndpoint?: { readonly host: string; readonly port: number; readonly ca: string | Buffer; readonly servername: string };
  /** Response body cap in bytes. Default 4 MiB. */
  readonly maxResponseBytes?: number;
  /** How long connecting may take, up to the moment the body is written. Default 30 s, never more than a send's wait. */
  readonly connectTimeoutMs?: number;
}

export interface DirectTransportOptions {
  /** Called at send time, inside the transport only. Null means no key is configured. */
  readonly readKey: () => string | null;
  /** Tests only: override connection target (e.g. local TLS/HTTP test server). Production callers never set this. */
  readonly testEndpoint?: {
    readonly scheme?: "https" | "http";
    readonly host: string;
    readonly port: number;
    readonly ca?: string | Buffer;
    readonly servername?: string;
  };
  /** Tests only: custom DNS lookup to verify SSRF / DNS-rebinding guards without hitting real DNS. */
  readonly lookup?: LookupFunction;
  /** Response body cap in bytes. Default 4 MiB. */
  readonly maxResponseBytes?: number;
  /** How long connecting may take, up to the moment the body is written. Default 30 s, never more than a send's wait. */
  readonly connectTimeoutMs?: number;
  /** Allow HTTPS connections to private RFC1918 / ULA LAN hosts (opt-in only). */
  readonly allowLan?: boolean;
}

const noSend: TransportResult = Object.freeze({ send: "no_send", status: null, body: null });

function ssrfError(): NodeJS.ErrnoException {
  const err = new Error("Destination IP blocked by Align egress policy") as NodeJS.ErrnoException;
  err.code = "ERR_ALIGN_SSRF_BLOCKED";
  return err;
}

/**
 * Wrap DNS resolution so every resolved IP is verified at connect time before any TCP SYN is sent.
 * Blocks cloud IMDS (169.254.0.0/16, fd00:ec2::254), link-local (fe80::/10), multicast, unspecified,
 * DNS-rebinding of public hosts to loopback, plain HTTP to non-loopback, and RFC1918 without allowLan.
 */
function guardedLookup(
  baseLookup: LookupFunction,
  policy: { readonly scheme: "https" | "http"; readonly isLoopbackDestination: boolean; readonly allowLan: boolean },
): LookupFunction {
  return (hostname, options, callback) => {
    baseLookup(hostname, options, (err, address, family) => {
      if (err) {
        callback(err, address, family);
        return;
      }
      if (Array.isArray(address)) {
        if (address.length === 0) {
          callback(ssrfError(), []);
          return;
        }
        // Fail closed if ANY resolved record points at a forbidden network (prevents multi-A/AAAA DNS rebinding).
        for (const entry of address) {
          if (!entry || typeof entry.address !== "string" || !isIpAllowedForTarget(entry.address, policy)) {
            callback(ssrfError(), []);
            return;
          }
        }
        callback(null, address);
        return;
      }
      if (typeof address !== "string" || !isIpAllowedForTarget(address, policy)) {
        callback(ssrfError(), "", 0);
        return;
      }
      callback(null, address, family);
    });
  };
}

/**
 * Direct provider-neutral transport over node:https (and node:http strictly for verified loopback IPs).
 * Never uses globalThis.fetch or proxy environment variables. Runs `beforeWrite({ keyId })` strictly
 * after TLS `secureConnect` + `socket.authorized === true` (or verified loopback TCP `connect`) and
 * immediately before `req.end(body)`.
 */
export function directTransport(provider: ReviewProvider, options: DirectTransportOptions): Transport {
  const test = options.testEndpoint;
  const scheme: "https" | "http" = test?.scheme ?? destinationScheme(provider.destination);
  const host = test ? test.host : provider.destination.host;
  const port = test ? test.port : destinationPort(provider.destination);
  const endpointPath = provider.destination.path;
  const servername = test?.servername ?? provider.destination.host;
  const allowLan = options.allowLan ?? provider.allowLan ?? false;
  const isLoopbackDestination = isLoopbackHostname(provider.destination.host);
  const bypassIpPolicyForLocalTest = Boolean(test && !options.lookup);
  const cap = Number.isSafeInteger(options.maxResponseBytes) && options.maxResponseBytes! > 0
    ? options.maxResponseBytes! : DEFAULT_MAX_RESPONSE_BYTES;
  const connectMs = Number.isSafeInteger(options.connectTimeoutMs) && options.connectTimeoutMs! > 0
    ? options.connectTimeoutMs! : DEFAULT_CONNECT_TIMEOUT_MS;
  const ipPolicy = { scheme, isLoopbackDestination, allowLan };
  const baseLookup: LookupFunction = options.lookup ?? ((hostname, opts, cb) => {
    (dns.lookup as unknown as LookupFunction)(hostname, opts, cb);
  });

  function post(body: Buffer, sendOptions: PostOptions): Promise<TransportResult> {
    return new Promise(resolve => {
      let send: SendState = "no_send";
      let status: number | null = null;
      let done = false;
      let checked = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let agent: HttpsAgent | http.Agent | undefined;
      let req: ClientRequest | undefined;
      function finish(bytes: Buffer | null) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(connectTimer);
        try { req?.destroy(); } catch { /* Already closed. */ }
        try { agent?.destroy(); } catch { /* Already closed. */ }
        // A status and a body exist only for a confirmed send.
        resolve(send === "sent" ? { send, status, body: bytes } : send === "unknown" ? { send, status: null, body: null } : noSend);
      }
      try {
        const timeoutMs = sendOptions.timeoutMs;
        if (!Buffer.isBuffer(body) || !Number.isFinite(timeoutMs) || timeoutMs <= 0 ||
            typeof sendOptions.beforeWrite !== "function") { finish(null); return; }

        // Plain HTTP is strictly limited to verified loopback or explicitly opted-in private LAN destinations.
        if (scheme === "http" && !isLoopbackDestination && !allowLan && !bypassIpPolicyForLocalTest) { finish(null); return; }

        // Enforce literal IP SSRF/loopback policy before opening any socket (Node skips lookup for IP literals).
        if (net.isIP(host) !== 0 && !bypassIpPolicyForLocalTest && !isIpAllowedForTarget(host, ipPolicy)) {
          finish(null);
          return;
        }

        const rawKey = options.readKey();
        let validKey: string | null = null;
        if (rawKey !== null) {
          if (typeof rawKey !== "string" || !KEY_SHAPE.test(rawKey)) { finish(null); return; }
          validKey = rawKey;
        } else if (provider.requiresKey) {
          finish(null);
          return;
        }

        const headers = provider.buildHeaders(validKey, body.byteLength);
        if (!headers) { finish(null); return; }
        const wireKeyId = validKey !== null ? keyFingerprint(validKey) : LOCAL_NO_KEY_ID;

        // The whole send, answer included, ends at timeoutMs. Before the body is written a shorter deadline applies, so
        // a connection that stalls gives up early, when nothing has left yet.
        timer = setTimeout(() => finish(null), Math.min(Math.ceil(timeoutMs), MAX_TIMER_MS));
        connectTimer = setTimeout(() => { if (send === "no_send") finish(null); }, Math.min(Math.ceil(timeoutMs), connectMs, MAX_TIMER_MS));

        const lookupFn = bypassIpPolicyForLocalTest ? undefined : guardedLookup(baseLookup, ipPolicy);

        const onResponse = (res: http.IncomingMessage) => {
          send = "sent"; // An HTTP response confirms the request arrived, whatever the response says.
          status = res.statusCode ?? null;
          res.on("error", () => finish(null));
          // A redirect is a failure. It is never followed.
          if (status === null || (status >= 300 && status < 400)) { finish(null); return; }
          const chunks: Buffer[] = [];
          let length = 0;
          res.on("data", (chunk: Buffer) => {
            length += chunk.length;
            if (length > cap) finish(null);
            else chunks.push(chunk);
          });
          res.on("end", () => finish(res.complete ? Buffer.concat(chunks, length) : null));
          res.on("close", () => finish(null));
        };

        if (scheme === "https") {
          // A private agent that ignores every proxy setting. Not global fetch and not the global agent.
          agent = new HttpsAgent({ keepAlive: false, maxSockets: 1, proxyEnv: {} });
          const target: HttpsRequestOptions & { autoSelectFamilyAttemptTimeout: number; lookup?: LookupFunction } = {
            protocol: "https:",
            host,
            port,
            path: endpointPath,
            method: "POST",
            agent,
            servername,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
            ...(test?.ca !== undefined ? { ca: test.ca } : {}),
            ...(lookupFn ? { lookup: lookupFn } : {}),
            autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS,
            headers,
          };
          req = httpsRequest(target, onResponse);
          req.on("error", () => finish(null));
          // Headers and body are written together by end(), so nothing reaches the socket before the recheck passes.
          req.once("socket", socket => {
            if (done) return;
            if (!(socket instanceof TLSSocket)) { finish(null); return; }
            socket.once("secureConnect", () => {
              if (done || checked) return;
              checked = true;
              try {
                if (socket.authorized !== true || socket.destroyed) { finish(null); return; }
                // Confirm connected peer IP as well (defense in depth against races).
                if (!bypassIpPolicyForLocalTest && typeof socket.remoteAddress === "string" &&
                    !isIpAllowedForTarget(socket.remoteAddress, ipPolicy)) {
                  finish(null);
                  return;
                }
                if (sendOptions.beforeWrite({ keyId: wireKeyId }) !== true || done) { finish(null); return; }
                send = "unknown"; // Once handed to the socket, only a response upgrades this. No retry when uncertain.
                clearTimeout(connectTimer);
                req!.end(body);
              } catch { finish(null); }
            });
          });
        } else {
          // Plain HTTP strictly for verified loopback endpoints.
          agent = new http.Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} } as http.AgentOptions);
          const target: http.RequestOptions & { autoSelectFamilyAttemptTimeout: number; lookup?: LookupFunction } = {
            protocol: "http:",
            host,
            port,
            path: endpointPath,
            method: "POST",
            agent,
            ...(lookupFn ? { lookup: lookupFn } : {}),
            autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS,
            headers,
          };
          req = http.request(target, onResponse);
          req.on("error", () => finish(null));
          req.once("socket", socket => {
            if (done) return;
            socket.once("connect", () => {
              if (done || checked) return;
              checked = true;
              try {
                const remote = socket.remoteAddress;
                if (socket.destroyed || typeof remote !== "string" || (!bypassIpPolicyForLocalTest && !isIpAllowedForTarget(remote, ipPolicy))) {
                  finish(null);
                  return;
                }
                if (sendOptions.beforeWrite({ keyId: wireKeyId }) !== true || done) { finish(null); return; }
                send = "unknown";
                clearTimeout(connectTimer);
                req!.end(body);
              } catch { finish(null); }
            });
          });
        }
      } catch { finish(null); }
    });
  }

  // The same reading and the same shape check as a send, so this names the key the next request would carry.
  function keyId(): string | null {
    try {
      const key = options.readKey();
      if (key === null) return provider.requiresKey ? null : LOCAL_NO_KEY_ID;
      return typeof key === "string" && KEY_SHAPE.test(key) ? keyFingerprint(key) : null;
    } catch { return null; }
  }

  return Object.freeze({ scheme, host, port, path: endpointPath, post, keyId });
}

/** Legacy OpenAI-pinned HTTPS transport (preserves 100% backwards compatibility with existing callers and tests). */
export function httpsTransport(options: HttpsTransportOptions): Transport {
  const provider = createOpenAIProvider({
    provider: "openai",
    host: OPENAI_HOST,
    path: OPENAI_PATH,
    account: "dedicated Align key",
    model: "gpt-6.1-sol",
    retention: "Not stored for training (provider abuse-monitoring retention applies)",
  });
  const inner = directTransport(provider, {
    readKey: options.readKey,
    ...(options.testEndpoint ? {
      testEndpoint: {
        scheme: "https",
        host: options.testEndpoint.host,
        port: options.testEndpoint.port,
        ca: options.testEndpoint.ca,
        servername: options.testEndpoint.servername,
      },
    } : {}),
    maxResponseBytes: options.maxResponseBytes,
    connectTimeoutMs: options.connectTimeoutMs,
  });
  return Object.freeze({ host: inner.host, path: inner.path, post: inner.post, keyId: inner.keyId });
}

/**
 * A `body` function runs after the request was written, so a test can change state while the provider "answers". When
 * it returns a promise, the answer arrives when the promise settles, so a test can let other work happen meanwhile.
 */
export type MockReply = {
  readonly kind: "response"; readonly status: number;
  readonly body: Buffer | string | (() => Buffer | string | Promise<Buffer | string>);
} |
  { readonly kind: "disconnect_before_response" } | { readonly kind: "never_connect" };
export interface MockTransport extends Transport { readonly sent: readonly Buffer[]; readonly attempts: number }

/**
 * In-process transport for tests of the layers above. Honours beforeWrite exactly like the real one. The reply
 * callback receives the request body and the 1-based attempt number.
 */
export function mockTransport(reply: (body: Buffer, attempt: number) => MockReply,
  target: { scheme?: "https" | "http"; host: string; port?: number; path: string; keyId?: () => string } = { host: OPENAI_HOST, path: OPENAI_PATH }): MockTransport {
  const sent: Buffer[] = [];
  let attempts = 0;
  return Object.freeze({
    ...(target.scheme !== undefined ? { scheme: target.scheme } : {}),
    host: target.host,
    ...(target.port !== undefined ? { port: target.port } : {}),
    path: target.path,
    get sent(): readonly Buffer[] { return sent; },
    get attempts(): number { return attempts; },
    async post(body: Buffer, sendOptions: PostOptions): Promise<TransportResult> {
      const attempt = ++attempts;
      await Promise.resolve(); // Never settle in the caller's own tick, like a real connection.
      let planned: MockReply;
      try {
        planned = reply(body, attempt);
        if (planned.kind === "never_connect") return noSend;
        if (sendOptions.beforeWrite(target.keyId ? { keyId: target.keyId() } : undefined) !== true) return noSend;
      } catch { return noSend; }
      sent.push(Buffer.from(body));
      if (planned.kind === "disconnect_before_response") return { send: "unknown", status: null, body: null };
      if (planned.status >= 300 && planned.status < 400) return { send: "sent", status: planned.status, body: null };
      const answer = typeof planned.body === "function" ? await planned.body() : planned.body;
      const bytes = typeof answer === "string" ? Buffer.from(answer, "utf8") : Buffer.from(answer);
      return { send: "sent", status: planned.status, body: bytes };
    },
  });
}
