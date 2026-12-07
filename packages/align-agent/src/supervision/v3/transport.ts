// The only external send path of the live v3 path. One POST to one fixed destination over a direct TLS connection.
// The send state starts at no_send, becomes unknown the moment the body is handed to the socket, and only an HTTP
// response upgrades it to sent. Nothing here retries, follows a redirect, logs, or surfaces an error object.
import { Agent, request } from "node:https";
import type { RequestOptions } from "node:https";
import type { ClientRequest } from "node:http";
import { TLSSocket } from "node:tls";
import { keyFingerprint, OPENAI_HOST, OPENAI_PATH } from "./config.ts";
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
const USER_AGENT = "align-local";
/** A key must be a single header-safe token. Anything else counts as no key, so it can never break the header. */
const KEY_SHAPE = /^[\x21-\x7e]{1,512}$/;
type PostOptions = Parameters<Transport["post"]>[1];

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

const noSend: TransportResult = Object.freeze({ send: "no_send", status: null, body: null });

/** The only external send path. Fixed host and path, system trust store, no proxy, no redirect, no retry. */
export function httpsTransport(options: HttpsTransportOptions): Transport {
  const test = options.testEndpoint;
  const host = test ? test.host : OPENAI_HOST;
  const port = test ? test.port : 443;
  const servername = test ? test.servername : OPENAI_HOST;
  const cap = Number.isSafeInteger(options.maxResponseBytes) && options.maxResponseBytes! > 0
    ? options.maxResponseBytes! : DEFAULT_MAX_RESPONSE_BYTES;
  const connectMs = Number.isSafeInteger(options.connectTimeoutMs) && options.connectTimeoutMs! > 0
    ? options.connectTimeoutMs! : DEFAULT_CONNECT_TIMEOUT_MS;

  function post(body: Buffer, sendOptions: PostOptions): Promise<TransportResult> {
    return new Promise(resolve => {
      let send: SendState = "no_send";
      let status: number | null = null;
      let done = false;
      let checked = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let agent: Agent | undefined;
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
        const key = options.readKey();
        if (typeof key !== "string" || !KEY_SHAPE.test(key)) { finish(null); return; }
        // A private agent that ignores every proxy setting. Not global fetch and not the global agent.
        agent = new Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} });
        // The whole send, answer included, ends at timeoutMs. Before the body is written a shorter deadline applies, so
        // a connection that stalls gives up early, when nothing has left yet.
        timer = setTimeout(() => finish(null), Math.min(Math.ceil(timeoutMs), MAX_TIMER_MS));
        connectTimer = setTimeout(() => { if (send === "no_send") finish(null); }, Math.min(Math.ceil(timeoutMs), connectMs, MAX_TIMER_MS));
        // The attempt time is a socket option that the request passes down. The request's own type does not list it.
        const target: RequestOptions & { autoSelectFamilyAttemptTimeout: number } = {
          protocol: "https:", host, port, path: OPENAI_PATH, method: "POST", agent,
          servername, rejectUnauthorized: true, minVersion: "TLSv1.2", ...(test ? { ca: test.ca } : {}),
          autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS,
          headers: {
            "content-type": "application/json", "content-length": body.byteLength, authorization: `Bearer ${key}`,
            connection: "close", "user-agent": USER_AGENT,
          },
        };
        req = request(target, res => {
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
        });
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
              // The fingerprint is of the key in this request's header, read once above.
              if (sendOptions.beforeWrite({ keyId: keyFingerprint(key) }) !== true || done) { finish(null); return; }
              send = "unknown"; // Once handed to the socket, only a response upgrades this. No retry when uncertain.
              clearTimeout(connectTimer);
              req!.end(body);
            } catch { finish(null); }
          });
        });
      } catch { finish(null); }
    });
  }

  // The same reading and the same shape check as a send, so this names the key the next request would carry.
  function keyId(): string | null {
    try {
      const key = options.readKey();
      return typeof key === "string" && KEY_SHAPE.test(key) ? keyFingerprint(key) : null;
    } catch { return null; }
  }

  return Object.freeze({ host, path: OPENAI_PATH, post, keyId });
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
  target: { host: string; path: string; keyId?: () => string } = { host: OPENAI_HOST, path: OPENAI_PATH }): MockTransport {
  const sent: Buffer[] = [];
  let attempts = 0;
  return Object.freeze({
    host: target.host,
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
