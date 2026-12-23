// The browser's way in to Mission Control (PLAN PR 6 task 8, pr6.md 2.3 and 4.2): a loopback HTTP listener on
// 127.0.0.1 with a port the OS picks, started only when `align open` asks for it (POST /ui/open over align-d's private
// socket or pipe), and closed by POST /ui/close, by align-d's close, or after idleMs (default 30 minutes) without an
// authenticated request.
//
// How a browser gets in (DECISIONS-RUN2 D43): POST /ui/open makes a one-time launch code (16 random bytes, 32 hex)
// that lives LAUNCH_CODE_TTL_MS (60 s), and writes a launch file for it: <home>/ui-launch/launch-<32 hex>.html, the
// folder 0700 and the file 0600 through the perms port (on Windows both inherit the home's access list, D41/D42). The
// file's name comes from separate random bytes, so it says nothing about the code. The file is a small page that sends
// the browser to http://127.0.0.1:<port>/ui#c=<code>: the code travels only in the URL fragment, which a browser never
// sends to a server or in a Referer. `align open` hands the opener the file's path (platform/opener.ts), so the code
// is in no program's argument list. The page trades the code once at POST /ui/session for the listener's session
// token, which lives only in align-d's memory and in the page's closure, and is new each time the listener starts.
// A code is single use: the trade, a failed trade with an expired code, and the code's expiry all delete its file.
// Leftover launch files (a crash, a stop while a code was live) are removed when align-d starts and whenever the
// listener opens; POST /ui/close and the listener's own close remove the live ones.
//
// What each request must pass, in this order (webGuard, pr6.md 4.2): a loopback peer; Host exactly 127.0.0.1:<port>
// (DNS rebinding); GET or POST (anything else, OPTIONS included, is 405 and never gets an Access-Control-* header,
// so a cross-origin request with the custom token header never passes its preflight); Sec-Fetch-Site, when sent,
// same-origin (the API) or none or same-origin (the page); Origin, when sent, exactly http://127.0.0.1:<port>; a POST
// with content-type application/json (415); and, except for GET /ui and POST /ui/session, the x-align-ui-token header
// equal to the session token, compared in constant time (401). Builder decision (D43 follow-on): the page itself
// (GET /ui) also accepts a cross-site or same-site Sec-Fetch-Site on a top-level navigation (Sec-Fetch-Mode navigate,
// Sec-Fetch-Dest document), because the launch file is a file:// page and a browser labels the navigation it starts
// as cross-site. The page carries no data and needs the code; it cannot be framed (frame-ancestors 'none',
// x-frame-options DENY).
//
// Server limits: headersTimeout 5 s, requestTimeout 10 s, keepAliveTimeout 5 s, at most 32 connections.
//
// None of this proves who is calling: a program the person runs can read the launch file or call POST /ui/open itself.
// The token and the checks keep other users' programs and web pages out; loosening a lock still needs the person's
// confirmation (ui/routes.ts relax).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { sendJson, UI_HEADERS } from "../http-io.ts";
import { LAUNCH_DIR, LAUNCH_FILE_NAME } from "../platform/opener.ts";
import type { PermsPort } from "../platform/perms.ts";
import type { UiRuntime, UiVia } from "./routes.ts";

/** How long a launch code (and its launch file) lives. */
export const LAUNCH_CODE_TTL_MS = 60_000;
/** Live launch codes kept at once; making one more drops the oldest (and deletes its file). */
export const LAUNCH_CODES_MAX = 8;
/** How long the listener stays open without an authenticated request. */
export const UI_IDLE_MS = 30 * 60_000;
export const UI_HEADERS_TIMEOUT_MS = 5_000;
export const UI_REQUEST_TIMEOUT_MS = 10_000;
export const UI_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const UI_MAX_CONNECTIONS = 32;

/** A launch code align-d made: when it ends and the file that carries it. */
export interface LaunchCode {
  readonly expires_at: number;
  readonly file: string;
  readonly timer: NodeJS.Timeout | null;
}

export interface UiListener {
  readonly server: http.Server;
  readonly port: number;
  /** When the last request that passed every check (token included) came in. */
  lastSeen: number;
  close(): Promise<void>;
}

/** What POST /ui/open answers: the launch file to open, the link inside it, the port and when the code ends. */
export interface UiLaunch {
  readonly launch_file: string;
  readonly url: string;
  readonly port: number;
  readonly expires_at: number;
}

/** The folder of a supervision home that holds launch files. */
export function launchDir(home: string): string {
  return path.join(home, LAUNCH_DIR);
}

/**
 * The launch page for one code: it sends the browser to the local /ui page with the code in the URL fragment only. A
 * link is there too, for a browser that does not follow the refresh. Port and code are checked, so nothing else can
 * be written into the page.
 */
export function launchPageHtml(port: number, code: string): string {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("A launch page needs the listener's port.");
  if (!/^[a-f0-9]{32}$/.test(code)) throw new Error("A launch page needs a 32 hex launch code.");
  const target = `http://127.0.0.1:${port}/ui#c=${code}`;
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
    `<meta http-equiv="refresh" content="0;url=${target}">`,
    "<title>Opening Align Mission Control</title>",
    "</head>",
    "<body>",
    `<p>Opening Align Mission Control. If nothing happens, <a href="${target}" rel="noreferrer">open it here</a>. The link works once, within a minute.</p>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function removeQuietly(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* gone already */
  }
}

/**
 * Remove every launch file left in <home>/ui-launch: entries named like a launch file (a regular file, or a link,
 * which is removed and never followed). Anything else in the folder is left alone. Returns how many were removed.
 * Never throws: a home with no such folder has nothing to remove.
 */
export function sweepLaunchFiles(home: string): number {
  const dir = launchDir(home);
  let names: string[];
  try {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return 0;
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    if (!LAUNCH_FILE_NAME.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st || !(st.isFile() || st.isSymbolicLink())) continue;
      fs.unlinkSync(file);
      n += 1;
    } catch {
      /* the next sweep tries again */
    }
  }
  return n;
}

/** Forget one code and delete its file. */
function dropCode(rt: UiRuntime, code: string): void {
  const c = rt.launchCodes.get(code);
  if (!c) return;
  rt.launchCodes.delete(code);
  if (c.timer) clearTimeout(c.timer);
  removeQuietly(c.file);
}

/** Forget every code that has ended by `now`, deleting its file. */
export function expireLaunchCodes(rt: UiRuntime, now: number): void {
  for (const [code, c] of [...rt.launchCodes]) if (c.expires_at <= now) dropCode(rt, code);
}

/** Forget every code and delete every file. */
export function clearLaunchCodes(rt: UiRuntime): void {
  for (const code of [...rt.launchCodes.keys()]) dropCode(rt, code);
}

/**
 * Make a launch code for the open listener and write its launch file (see the header). The folder is made private
 * (rt.perms.secureDir) and must be a real folder, not a link; the file is created exclusively, 0600, then
 * rt.perms.secureFile. Throws a plain error when the file cannot be written; then no code is kept.
 */
export function newLaunch(rt: UiRuntime, now: number): UiLaunch {
  const perms: PermsPort = rt.perms;
  const listener = rt.listener;
  if (!listener) throw new Error("Mission Control's local page is not open.");
  expireLaunchCodes(rt, now);
  while (rt.launchCodes.size >= LAUNCH_CODES_MAX) {
    const oldest = rt.launchCodes.keys().next().value as string;
    dropCode(rt, oldest);
  }
  const dir = launchDir(rt.home);
  // Look before securing: secureDir makes the folder and changes its mode, and on POSIX both follow a link, so a
  // planted link (or a file) at this name is refused before anything is done to it or to what it points at.
  const notFolder = (): Error => new Error(`Align cannot use ${dir} for its launch files: it is not a folder.`);
  const before = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (before && (!before.isDirectory() || before.isSymbolicLink())) throw notFolder();
  try {
    perms.secureDir(dir);
  } catch (err) {
    throw new Error(`Align could not make its launch folder ${dir} private: ${(err as Error).message}`);
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw notFolder();
  const code = rt.random(16).toString("hex");
  const file = path.join(dir, `launch-${rt.random(16).toString("hex")}.html`);
  try {
    fs.writeFileSync(file, launchPageHtml(listener.port, code), { mode: 0o600, flag: "wx" });
    perms.secureFile(file);
  } catch (err) {
    removeQuietly(file);
    throw new Error(`Align could not write its launch file: ${(err as Error).message}`);
  }
  const expires_at = now + rt.codeTtlMs;
  const timer = setTimeout(() => {
    if (rt.launchCodes.get(code)?.file === file) dropCode(rt, code);
  }, Math.max(1, rt.codeTtlMs));
  timer.unref();
  rt.launchCodes.set(code, { expires_at, file, timer });
  return { launch_file: file, url: `http://127.0.0.1:${listener.port}/ui#c=${code}`, port: listener.port, expires_at };
}

/**
 * Trade a launch code for the session token: the code is forgotten and its file deleted whatever the outcome. Null for
 * a code align-d did not make, one already used, or one that has ended.
 */
export function redeemLaunchCode(rt: UiRuntime, code: unknown, now: number): string | null {
  if (typeof code !== "string" || !rt.launchCodes.has(code)) {
    expireLaunchCodes(rt, now);
    return null;
  }
  const c = rt.launchCodes.get(code)!;
  dropCode(rt, code);
  expireLaunchCodes(rt, now);
  if (c.expires_at <= now || !rt.listener || !rt.sessionToken) return null;
  return rt.sessionToken;
}

type GuardResult = { ok: true } | { ok: false; status: 401 | 403 | 405 | 415; error: string };

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" ? v : Array.isArray(v) ? v.join(",") : undefined;
}

function sameToken(given: string | undefined, expected: string | null): boolean {
  if (!expected || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * The checks every request on the loopback listener passes before ui/routes.ts sees it, in pr6.md 4.2's order (see the
 * header). needToken: false only for GET /ui and POST /ui/session.
 */
export function webGuard(req: http.IncomingMessage, port: number, rt: UiRuntime, needToken: boolean): GuardResult {
  const addr = req.socket.remoteAddress ?? "";
  if (addr !== "127.0.0.1" && addr !== "::ffff:127.0.0.1") return { ok: false, status: 403, error: "loopback only" };
  if (req.headers.host !== `127.0.0.1:${port}`) return { ok: false, status: 403, error: "wrong host" };
  const method = req.method ?? "";
  if (method !== "GET" && method !== "POST") return { ok: false, status: 405, error: "GET and POST only" };
  const pathname = (req.url ?? "").split(/[?#]/)[0];
  const page = method === "GET" && pathname === "/ui";
  const site = header(req, "sec-fetch-site");
  if (site !== undefined) {
    const topLevel = header(req, "sec-fetch-mode") === "navigate" && header(req, "sec-fetch-dest") === "document";
    const allowed = site === "same-origin" || (page && (site === "none" || ((site === "cross-site" || site === "same-site") && topLevel)));
    if (!allowed) return { ok: false, status: 403, error: "cross-site request" };
  }
  const origin = header(req, "origin");
  if (origin !== undefined && origin !== `http://127.0.0.1:${port}`) return { ok: false, status: 403, error: "browser origin not allowed" };
  if (method === "POST") {
    const type = (header(req, "content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return { ok: false, status: 415, error: "send application/json" };
  }
  if (needToken && !sameToken(header(req, "x-align-ui-token"), rt.sessionToken)) return { ok: false, status: 401, error: "not signed in" };
  return { ok: true };
}

/** Whether a request on the loopback listener needs the session token: everything but the page and the code trade. */
function needsToken(method: string | undefined, pathname: string): boolean {
  return !((method === "GET" && pathname === "/ui") || (method === "POST" && pathname === "/ui/session"));
}

/**
 * Start the loopback listener on 127.0.0.1 (port 0 unless o.port), with a new session token, after removing leftover
 * launch files. `handle` serves a request that passed webGuard (ui/routes.ts handleUi with via "web"). The listener
 * closes itself after rt.idleMs without an authenticated request; its close forgets the token and every launch code.
 */
export async function listenUi(
  rt: UiRuntime,
  handle: (req: http.IncomingMessage, res: http.ServerResponse, url: URL, via: UiVia) => Promise<void>,
  o: { port?: number } = {},
): Promise<UiListener> {
  sweepLaunchFiles(rt.home);
  clearLaunchCodes(rt);
  let port = 0;
  let listener: UiListener | null = null;
  const server = http.createServer({
    headersTimeout: UI_HEADERS_TIMEOUT_MS,
    requestTimeout: UI_REQUEST_TIMEOUT_MS,
    keepAliveTimeout: UI_KEEP_ALIVE_TIMEOUT_MS,
  }, async (req, res) => {
    try {
      const pathname = (req.url ?? "/").split(/[?#]/)[0];
      const guard = webGuard(req, port, rt, needsToken(req.method, pathname));
      if (!guard.ok) {
        req.resume();
        return sendJson(res, guard.status, { error: guard.error }, UI_HEADERS);
      }
      if (listener && needsToken(req.method, pathname)) listener.lastSeen = rt.now();
      const url = new URL(pathname || "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== "/ui" && !url.pathname.startsWith("/ui/")) return sendJson(res, 404, { error: "not found" }, UI_HEADERS);
      await handle(req, res, url, "web");
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "internal error" : (err as Error).message }, UI_HEADERS);
      else res.end();
    }
  });
  server.headersTimeout = UI_HEADERS_TIMEOUT_MS;
  server.requestTimeout = UI_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = UI_KEEP_ALIVE_TIMEOUT_MS;
  server.maxConnections = UI_MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  port = (server.address() as net.AddressInfo).port;
  rt.sessionToken = rt.random(32).toString("hex");
  let idle: NodeJS.Timeout | null = null;
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      if (idle) clearTimeout(idle);
      idle = null;
      if (rt.listener === listener) {
        rt.listener = null;
        rt.sessionToken = null;
        clearLaunchCodes(rt);
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    })();
    return closing;
  };
  listener = { server, port, lastSeen: rt.now(), close };
  const checkIdle = (): void => {
    if (!listener || rt.listener !== listener) return;
    const left = listener.lastSeen + rt.idleMs - rt.now();
    if (left <= 0) {
      void close();
      return;
    }
    idle = setTimeout(checkIdle, left);
    idle.unref();
  };
  idle = setTimeout(checkIdle, Math.max(1, rt.idleMs));
  idle.unref();
  rt.listener = listener;
  return listener;
}
