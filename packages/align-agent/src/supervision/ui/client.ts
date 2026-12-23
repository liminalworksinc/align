// The client `align top` (and `align open`) use to talk to the Align background service over its private endpoint:
// the Unix socket (or, from PR 6, the Windows named pipe) or, in tests, a loopback TCP port.
//
// Every HTTP status resolves with the parsed body: 202, 400, 401, 404, 409 and 429 replies are data the caller reads
// (for example a 409 that carries the terminal command to run). Only transport failures reject: a connection error
// (the error keeps its code, so ENOENT and ECONNREFUSED can be shown as "the background service is not running"), the
// time limit (code ETIMEDOUT), a reply over 64 KB, and a reply cut off part way (code ECONNRESET, with plain words:
// Node destroys such a reply with its own ECONNRESET "aborted" error, which is kept as the cause). If a reply ever
// closed with neither an end nor an error, the time limit would still settle the request. No request carries an
// Origin header, because the private socket refuses any request that has one (daemon.ts:525).
//
// Before any request on a socket path or pipe name, the endpoint must pass isPrivateEndpoint, the same check the hook
// clients make (workspace-hook.ts:86 and :174, wake-cli.ts:9 and :45, through endpoint.ts isPrivateSocket): on macOS
// and Linux a socket owned by this user with no group or other bits, on Windows only Align's exact pipe shape.
// Anything else (a missing socket, a socket other users can open, the Windows "unset" name another user could have
// created) rejects with code ENOENT, which callers show as "the background service is not running", and no connection
// is made. A port number (the TCP test daemon) is not checked. On a Windows pipe the connection then runs the D40 proof
// (platform/ipc.ts) before any request byte is sent: a pipe whose holder does not prove it holds this home's salt
// rejects with code ECONNREFUSED (and a `proof` field), the same "not running" path; the proof gets at most 1 s of the
// request's time limit.
import http from "node:http";
import { requestOptions, type Endpoint } from "../endpoint.ts";
import { IPC_PROOF_CLI_TIMEOUT_MS, isPrivateEndpoint } from "../platform/ipc.ts";

export interface UiClient {
  get(path: string): Promise<{ status: number; json: any }>;
  post(path: string, body: unknown): Promise<{ status: number; json: any }>;
}

const DEFAULT_TIMEOUT_MS = 2_000;
/** The longest delay setTimeout takes. Node runs a timer with a longer delay after 1 ms instead (TimeoutOverflowWarning). */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Same reply cap as the hook client (workspace-hook.ts:10) and `align supervise wake` (wake-cli.ts:18). align-d's
 * /ui/state reply is kept at or under it (ui/state.ts UI_STATE_MAX_BYTES), or this client could not read it.
 */
export const MAX_REPLY = 64 * 1024;

/** What a caller shows when align-d's reply stops part way, for example because align-d stopped while answering. */
const CUT_SHORT = "The Align background service closed the connection before it finished replying.";

function codedError(message: string, code: string, cause?: unknown): NodeJS.ErrnoException {
  const err = (cause === undefined ? new Error(message) : new Error(message, { cause })) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/** Whether the client may connect: a port number, or a socket path or pipe name that passes isPrivateEndpoint. */
function mayConnect(endpoint: Endpoint): boolean {
  if (typeof endpoint === "number") return true;
  try {
    return typeof endpoint === "string" && isPrivateEndpoint(endpoint);
  } catch {
    return false;
  }
}

function exchange(endpoint: Endpoint, timeoutMs: number, method: "GET" | "POST", path: string, body?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    if (typeof path !== "string" || !path.startsWith("/")) {
      reject(new TypeError("A Mission Control request path must start with /."));
      return;
    }
    if (!mayConnect(endpoint)) {
      reject(codedError(`The Align background service is not running: there is no private Align endpoint at ${String(endpoint)}.`, "ENOENT"));
      return;
    }
    const data = body === undefined ? undefined : Buffer.from(body, "utf8");
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (err: Error) => finish(() => reject(err));

    const req = http.request(
      {
        // A new connection per request: a pooled keep-alive connection the service already closed would fail the next
        // poll with ECONNRESET, and over a local socket a fresh connection costs almost nothing. On a Windows pipe
        // requestOptions brings its own agent (one connection per request, after the D40 proof), which must win over
        // `agent: false`: with `agent: false` Node would connect without the proof. So `agent: false` comes first.
        agent: false,
        ...requestOptions(endpoint, { proofTimeoutMs: Math.min(timeoutMs, IPC_PROOF_CLI_TIMEOUT_MS) }),
        method,
        path,
        headers: data
          ? { accept: "application/json", "content-type": "application/json", "content-length": data.length }
          : { accept: "application/json" },
      },
      (res) => {
        // Node destroys a reply whose connection closes before it is complete with ECONNRESET "aborted" (an error a
        // person cannot read); the caller gets the same code with plain words. Other errors pass through as they are.
        res.on("error", (err: NodeJS.ErrnoException) => {
          fail(err?.code === "ECONNRESET" ? codedError(CUT_SHORT, "ECONNRESET", err) : err);
        });
        const tooLarge = () => {
          const err = codedError("The Align background service sent a reply larger than 64 KB.", "ERR_UI_REPLY_TOO_LARGE");
          fail(err);
          res.destroy(err);
        };
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > MAX_REPLY) {
          tooLarge();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_REPLY) {
            tooLarge();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          if (text.length > 0) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          finish(() => resolve({ status: res.statusCode ?? 0, json }));
        });
      },
    );
    req.on("error", fail);
    timer = setTimeout(() => {
      const err = codedError(`The Align background service did not answer within ${timeoutMs} ms.`, "ETIMEDOUT");
      fail(err);
      req.destroy(err);
    }, timeoutMs);
    req.end(data);
  });
}

/**
 * A client for the Mission Control routes on endpoint (a socket path or, for the TCP test daemon, a port number).
 * timeoutMs (default 2 s) bounds each whole request, reply included. A value that is not a positive finite number
 * uses the default, and a value above 2,147,483,647 ms (about 24.8 days, the longest timer Node runs) is held at that.
 */
export function uiClient(endpoint: Endpoint, timeoutMs: number = DEFAULT_TIMEOUT_MS): UiClient {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMER_MS) : DEFAULT_TIMEOUT_MS;
  return {
    get(path) {
      return exchange(endpoint, limit, "GET", path);
    },
    async post(path, body) {
      // An absent body is sent as an empty object; the routes that take no fields expect `{}`.
      const text = body === undefined ? "{}" : JSON.stringify(body);
      if (typeof text !== "string") throw new TypeError("The request body cannot be sent as JSON.");
      return exchange(endpoint, limit, "POST", path, text);
    },
  };
}
