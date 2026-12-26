// Mission Control in a browser (PLAN PR 6 task 8, pr6.md 4.2, DECISIONS-RUN2 D43): the loopback listener align-d opens
// for POST /ui/open (ui/server.ts), the launch file that carries the one-time code, the page (ui/web-popover.ts) and the
// checks every request on the listener passes. Each test runs a real align-d on a private Unix socket under
// /tmp/align-mc-* and talks to the listener on 127.0.0.1 the way a browser would, headers included. No browser opens:
// the opener here is the recording fake of platform/opener.ts. Every align-d gets its confirmation port from the test.
// Every mission, home, code and token in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { startDaemon, type DaemonOptions } from "../../src/supervision/daemon.ts";
import { readFleet } from "../../src/supervision/engine/fleet.ts";
import { isLaunchFilePath, LAUNCH_DIR, NOT_A_LAUNCH_FILE_TEXT, openerFor } from "../../src/supervision/platform/opener.ts";
import { UI_STOPPED_TEXT } from "../../src/supervision/ui/routes.ts";
import {
  LAUNCH_CODE_TTL_MS, LAUNCH_CODES_MAX, launchPageHtml, UI_HEADERS_TIMEOUT_MS, UI_IDLE_MS, UI_KEEP_ALIVE_TIMEOUT_MS, UI_MAX_CONNECTIONS, UI_REQUEST_TIMEOUT_MS,
} from "../../src/supervision/ui/server.ts";
import { linkLine } from "../../src/supervision/ui-cli.ts";
import { POPOVER_CSP, POPOVER_HTML, POPOVER_SCRIPT, POPOVER_STYLE } from "../../src/supervision/ui/web-popover.ts";
import { HANDOFF_HEADER } from "../../src/supervision/engine/handoff.ts";
import { fakeClock, seedEvent } from "./mc-support/fixtures.ts";
import { fakeConfirm, seedMission, seedSession } from "./mc-support/ui-fixtures.ts";

const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };
const LAUNCH_NAME = /^launch-[a-f0-9]{32}\.html$/;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

function send(o: http.RequestOptions, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(o, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** A request to align-d's private socket, as `align open` makes it. */
function onSocket(socketPath: string, method: string, p: string, body?: unknown): Promise<Reply> {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return send({ socketPath, method, path: p, headers: { "content-type": "application/json", ...(data ? { "content-length": Buffer.byteLength(data) } : {}) } }, data);
}

/**
 * A request to the loopback listener with what a browser's fetch from the page sends: Host, Origin, Sec-Fetch-Site
 * same-origin, application/json for a POST, and the token when given. `headers` replaces any of them (undefined
 * leaves one out).
 */
function onWeb(port: number, method: string, p: string, o: { body?: unknown; token?: string; headers?: Record<string, string | undefined> } = {}): Promise<Reply> {
  const data = o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
  const headers: Record<string, string | number | undefined> = {
    host: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    ...(method === "POST" ? { "content-type": "application/json" } : {}),
    ...(o.token ? { "x-align-ui-token": o.token } : {}),
    ...(data ? { "content-length": Buffer.byteLength(data) } : {}),
    ...(o.headers ?? {}),
  };
  for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k];
  return send({ host: "127.0.0.1", port, method, path: p, headers: headers as http.OutgoingHttpHeaders, agent: false }, data);
}

/** Whether anything still accepts a connection on the port. */
function refused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/ui", method: "GET", agent: false }, (res) => {
      res.resume();
      resolve(false);
    });
    req.on("error", (err: NodeJS.ErrnoException) => resolve(err.code === "ECONNREFUSED" || err.code === "ECONNRESET"));
    req.end();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every file under a folder, recursively. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** The files under dir whose bytes contain text. */
function filesHolding(dir: string, text: string): string[] {
  return filesUnder(dir).filter((f) => fs.readFileSync(f).includes(Buffer.from(text)));
}

async function webDaemon(t: test.TestContext, over: DaemonOptions = {}, prepare?: (sup: string) => void) {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  prepare?.(sup);
  const d = await startDaemon({
    home: sup, workers: false, privateSocket: true, wake: null, env: { HOME: base, PATH: process.env.PATH },
    ui: { confirm: fakeConfirm({ mode: "terminal" }) }, ...over,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await d.close();
  };
  t.after(async () => {
    await close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const open = async (): Promise<{ launch_file: string; url: string; port: number; expires_at: number; code: string }> => {
    const r = await onSocket(d.socketPath!, "POST", "/ui/open", {});
    assert.equal(r.status, 200, r.text);
    const code = /#c=([a-f0-9]{32})$/.exec(r.json.url)?.[1];
    assert.ok(code, r.json.url);
    return { ...r.json, code };
  };
  const session = async (port: number, code: string): Promise<Reply> => onWeb(port, "POST", "/ui/session", { body: { code } });
  return { d, base, sup, db: d.ctx.db, open, session, close, health: async () => (await onSocket(d.socketPath!, "GET", "/health")).json };
}

// ---- The page ---------------------------------------------------------------------------------------------------------

test("the page is self-contained: under 150 KB, no inline handlers, no outside URLs, and its CSP is its own script and style by hash", () => {
  assert.ok(Buffer.byteLength(POPOVER_HTML) < 150 * 1024, `${Buffer.byteLength(POPOVER_HTML)} bytes`);
  assert.doesNotMatch(POPOVER_HTML, /\son[a-z]+\s*=/i, "no inline event handlers");
  assert.doesNotMatch(POPOVER_HTML, /https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}\//i, "no outside URLs");
  assert.doesNotMatch(POPOVER_HTML, /javascript:|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  assert.doesNotMatch(POPOVER_HTML, /<(link|img|iframe|object|embed|form|base)\b/i);
  assert.doesNotMatch(POPOVER_HTML, /[\u2013\u2014]/);
  assert.equal(POPOVER_SCRIPT.includes("</script"), false);
  assert.ok(POPOVER_HTML.includes(`<script>${POPOVER_SCRIPT}</script>`));
  assert.ok(POPOVER_HTML.includes(`<style>${POPOVER_STYLE}</style>`));
  assert.match(POPOVER_STYLE, /\nmain\{[^}]*overflow-wrap:anywhere/, "a very long word an agent wrote breaks; it does not widen the page");
  assert.equal((POPOVER_HTML.match(/<script\b/g) ?? []).length, 1, "one script");
  const hash = (s: string) => `'sha256-${crypto.createHash("sha256").update(s, "utf8").digest("base64")}'`;
  assert.equal(
    POPOVER_CSP,
    `default-src 'none'; script-src ${hash(POPOVER_SCRIPT)}; style-src ${hash(POPOVER_STYLE)}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  // The script parses (it is never run here).
  assert.doesNotThrow(() => new Function(POPOVER_SCRIPT));
  // It keeps the code out of the address bar and the token in memory only.
  assert.match(POPOVER_SCRIPT, /history\.replaceState\(null, "", "\/ui"\)/);
  assert.doesNotMatch(POPOVER_SCRIPT, /localStorage|sessionStorage|document\.cookie|indexedDB/);
  // Governed launch, Remote Control, AFK delta, and Visual Proof Card controls stay inside the strict CSP bundle.
  for (const snippet of ["Open in Remote Control", "align lane land ", "align relay ", "align back", "claude-devtools"]) {
    assert.ok(POPOVER_SCRIPT.includes(snippet), `missing popover control: ${snippet}`);
  }
});

test("the page maps each mission action to its /ui route: Lock to design only posts design_only to /mode; a terminal-only action has no route", () => {
  // routeFor and the id patterns, cut from the page's own script and run alone (they touch no DOM).
  const cut = (from: string, to: string) => {
    const a = POPOVER_SCRIPT.indexOf(from);
    const b = POPOVER_SCRIPT.indexOf(to, a + from.length);
    assert.ok(a >= 0 && b > a, from);
    return POPOVER_SCRIPT.slice(a, b);
  };
  const ids = `${cut("const MISSION", "\n")}\n${cut("const ACTION", "\n")}`;
  const routeFor = new Function(`${ids}\n${cut("function routeFor(", "\n  function actions(")}\nreturn routeFor;`)() as
    (kind: string, item: { id: string }, a: { id: string }) => { path: string; body: unknown } | null;
  const mission = { id: "ms_00000000000000ab" };
  assert.deepEqual(routeFor("mission", mission, { id: "mode" }), { path: "/ui/mission/ms_00000000000000ab/mode", body: { mode: "design_only" } });
  assert.deepEqual(routeFor("mission", mission, { id: "pause" }), { path: "/ui/mission/ms_00000000000000ab/pause", body: {} });
  assert.deepEqual(routeFor("mission", mission, { id: "resume" }), { path: "/ui/mission/ms_00000000000000ab/resume", body: {} });
  assert.deepEqual(routeFor("mission", mission, { id: "revoke_pass" }), { path: "/ui/mission/ms_00000000000000ab/pass", body: { hours: 0 } });
  assert.equal(routeFor("mission", mission, { id: "failover" }), null, "shown as its terminal command");
  assert.equal(routeFor("mission", { id: "ms_short" }, { id: "mode" }), null, "an id without its shape builds no path");
});

test("GET /ui serves the page with its CSP and headers, to a navigation (the launch file's too) and to nothing else", posixOnly, async (t) => {
  const w = await webDaemon(t);
  const { port } = await w.open();
  const nav = { origin: undefined, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  for (const site of ["none", "cross-site", "same-site", "same-origin", undefined]) {
    const r = await onWeb(port, "GET", "/ui", { headers: { ...nav, "sec-fetch-site": site } });
    assert.equal(r.status, 200, `${site}: ${r.text}`);
    assert.equal(r.text, POPOVER_HTML);
    assert.equal(r.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(r.headers["content-security-policy"], POPOVER_CSP);
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["cross-origin-opener-policy"], "same-origin");
    assert.equal(r.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(r.headers["content-length"], String(Buffer.byteLength(POPOVER_HTML)));
    assert.equal(Object.keys(r.headers).some((h) => h.startsWith("access-control-")), false);
  }
  // Another site's fetch, frame or script tag for the page: refused.
  for (const [site, mode, dest] of [["cross-site", "cors", "empty"], ["cross-site", "navigate", "iframe"], ["same-site", "no-cors", "script"], ["cross-site", "no-cors", "document"]]) {
    const r = await onWeb(port, "GET", "/ui", { headers: { origin: undefined, "sec-fetch-site": site, "sec-fetch-mode": mode, "sec-fetch-dest": dest } });
    assert.equal(r.status, 403, `${site} ${mode} ${dest}`);
  }
  // A navigation is allowed the page only, never the data.
  assert.equal((await onWeb(port, "GET", "/ui/state", { headers: { ...nav, "sec-fetch-site": "none" } })).status, 403);
  assert.equal((await onWeb(port, "GET", "/ui/state", { headers: { ...nav, "sec-fetch-site": "cross-site" } })).status, 403);
});

test("the PLAN's listener limits: a 60 second launch code, 30 idle minutes, 5 s headers, 10 s request, 5 s keep-alive, 32 connections, set on the server", posixOnly, async (t) => {
  assert.equal(LAUNCH_CODE_TTL_MS, 60_000);
  assert.equal(UI_IDLE_MS, 30 * 60_000);
  assert.equal(UI_HEADERS_TIMEOUT_MS, 5_000);
  assert.equal(UI_REQUEST_TIMEOUT_MS, 10_000);
  assert.equal(UI_KEEP_ALIVE_TIMEOUT_MS, 5_000);
  assert.equal(UI_MAX_CONNECTIONS, 32);
  // The line align open prints says the same life as the code has.
  assert.equal(linkLine("http://127.0.0.1:4100/ui#c=" + "0".repeat(32)), `Mission Control: http://127.0.0.1:4100/ui#c=${"0".repeat(32)} (link works once, for ${LAUNCH_CODE_TTL_MS / 1000} seconds)`);
  const w = await webDaemon(t);
  await w.open();
  const server = w.d.ctx.ui!.listener!.server;
  assert.deepEqual(
    { headers: server.headersTimeout, request: server.requestTimeout, keepAlive: server.keepAliveTimeout, connections: server.maxConnections },
    { headers: 5_000, request: 10_000, keepAlive: 5_000, connections: 32 },
  );
  assert.equal(w.d.ctx.ui!.idleMs, UI_IDLE_MS, "the daemon's listener closes after the PLAN's idle time");
  assert.equal(w.d.ctx.ui!.codeTtlMs, LAUNCH_CODE_TTL_MS);
});

// ---- Launch files (D43) ------------------------------------------------------------------------------------------------

test("D43: POST /ui/open writes a launch file in a 0700 folder, 0600, that holds the code; the opener gets only its path", posixOnly, async (t) => {
  const w = await webDaemon(t);
  const before = Date.now();
  const l = await w.open();
  const dir = path.join(w.sup, LAUNCH_DIR);
  assert.equal(path.dirname(l.launch_file), dir);
  assert.match(path.basename(l.launch_file), LAUNCH_NAME);
  assert.equal(path.basename(l.launch_file).includes(l.code), false, "the file's name says nothing about the code");
  assert.equal(isLaunchFilePath(l.launch_file, process.platform, w.sup), true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(l.launch_file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(l.launch_file, "utf8"), launchPageHtml(l.port, l.code));
  assert.equal(l.url, `http://127.0.0.1:${l.port}/ui#c=${l.code}`);
  assert.ok(l.expires_at >= before + LAUNCH_CODE_TTL_MS && l.expires_at <= Date.now() + LAUNCH_CODE_TTL_MS);
  const page = fs.readFileSync(l.launch_file, "utf8");
  assert.match(page, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'">/);
  assert.match(page, /<meta name="referrer" content="no-referrer">/);
  assert.doesNotMatch(page, /<script/i);
  // On disk, the code is in that file and nowhere else.
  assert.deepEqual(filesHolding(w.base, l.code), [l.launch_file]);

  // The opener `align open` uses is handed the file's path, never the link: no program's argv holds the code.
  const runs: [string, string[]][] = [];
  for (const platform of ["darwin", "linux"] as const) {
    const opener = openerFor({ platform, env: { DISPLAY: ":0" }, run: async (cmd, args) => void runs.push([cmd, [...args]]), which: () => null, readFile: () => "6.8.0-synthetic\n", home: w.sup });
    assert.equal(await opener.open(l.launch_file), "opened");
    await assert.rejects(opener.open(l.url), { message: NOT_A_LAUNCH_FILE_TEXT });
  }
  assert.deepEqual(runs, [["open", [l.launch_file]], ["xdg-open", [l.launch_file]]]);
  for (const [, argv] of runs) assert.equal(argv.join(" ").includes(l.code), false);

  // At most LAUNCH_CODES_MAX live codes: one more drops the oldest and its file.
  const more = [];
  for (let i = 0; i < LAUNCH_CODES_MAX; i++) more.push(await w.open());
  assert.equal(more[0].port, l.port, "one listener for every open");
  assert.equal(fs.existsSync(l.launch_file), false, "the oldest code went with its file");
  assert.equal(fs.readdirSync(dir).length, LAUNCH_CODES_MAX);
  assert.equal((await w.session(l.port, l.code)).status, 401);
});

test("D43: a code is traded once for the session token; its file is gone after the trade and after expiry; the token is never on disk or in /health", posixOnly, async (t) => {
  const w = await webDaemon(t);
  const l = await w.open();
  const traded = await w.session(l.port, l.code);
  assert.equal(traded.status, 200, traded.text);
  assert.match(traded.json.token, /^[a-f0-9]{64}$/);
  assert.equal(traded.headers["cache-control"], "no-store");
  assert.equal(fs.existsSync(l.launch_file), false, "the file goes with the trade");
  const again = await w.session(l.port, l.code);
  assert.equal(again.status, 401, "a code works once");
  assert.equal(again.json.error, "This link was already used or has expired. Run align open for a new one.");
  // Neither the token nor the code is on disk, and /health names only whether the listener is open and its port.
  assert.deepEqual(filesHolding(w.base, traded.json.token), []);
  assert.deepEqual(filesHolding(w.base, l.code), []);
  const health = await w.health();
  assert.deepEqual(health.ui, { listening: true, port: l.port });
  const text = JSON.stringify(health);
  assert.equal(text.includes(traded.json.token) || text.includes(l.code), false);
  // A code that was never made, and one of the wrong shape.
  assert.equal((await w.session(l.port, "0".repeat(32))).status, 401);
  assert.equal((await w.session(l.port, "not-a-code")).status, 400);

  // Expiry: the file is removed when the code ends, and the code no longer trades.
  const quick = await webDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), codeTtlMs: 60 } });
  const q = await quick.open();
  assert.equal(fs.existsSync(q.launch_file), true);
  await sleep(250);
  assert.equal(fs.existsSync(q.launch_file), false, "gone at expiry");
  assert.equal((await quick.session(q.port, q.code)).status, 401);

  // A code past its end that the timer has not removed yet (align-d's clock is ahead): refused, and its file goes.
  const clock = fakeClock();
  const late = await webDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const c = await late.open();
  assert.equal(c.expires_at, clock.now() + LAUNCH_CODE_TTL_MS);
  clock.advance(LAUNCH_CODE_TTL_MS);
  assert.equal((await late.session(c.port, c.code)).status, 401);
  assert.equal(fs.existsSync(c.launch_file), false);
});

test("D43: launch files left behind are removed when align-d starts; anything else in the folder, and a link's target, stay", posixOnly, async (t) => {
  let outside = "";
  const left: string[] = [];
  const w = await webDaemon(t, {}, (sup) => {
    const dir = path.join(sup, LAUNCH_DIR);
    fs.mkdirSync(dir, { mode: 0o700 });
    for (let i = 0; i < 2; i++) {
      const f = path.join(dir, `launch-${crypto.randomBytes(16).toString("hex")}.html`);
      fs.writeFileSync(f, launchPageHtml(43210, crypto.randomBytes(16).toString("hex")), { mode: 0o600 });
      left.push(f);
    }
    outside = path.join(sup, "synthetic-target.txt");
    fs.writeFileSync(outside, "synthetic", { mode: 0o600 });
    const link = path.join(dir, `launch-${"ab".repeat(16)}.html`);
    fs.symlinkSync(outside, link);
    left.push(link);
    fs.writeFileSync(path.join(dir, "notes.txt"), "synthetic notes", { mode: 0o600 });
  });
  const dir = path.join(w.sup, LAUNCH_DIR);
  for (const f of left) assert.equal(fs.existsSync(f) || fs.lstatSync(f, { throwIfNoEntry: false }) !== undefined, false, f);
  assert.deepEqual(fs.readdirSync(dir), ["notes.txt"]);
  assert.equal(fs.readFileSync(outside, "utf8"), "synthetic", "the link was removed, not followed");

  // POST /ui/close closes the listener and removes the live launch files too.
  const l = await w.open();
  const closed = await onSocket(w.d.socketPath!, "POST", "/ui/close", {});
  assert.deepEqual([closed.status, closed.json], [200, { closed: true }]);
  assert.equal(fs.existsSync(l.launch_file), false);
  assert.deepEqual((await w.health()).ui, { listening: false, port: null });
  assert.equal(await refused(l.port), true);
  assert.deepEqual((await onSocket(w.d.socketPath!, "POST", "/ui/close", {})).json, { closed: false });
});

test("D43: a link or a file at the launch folder's name is refused with a plain sentence before anything is done to it or its target", posixOnly, async (t) => {
  const w = await webDaemon(t);
  const dir = path.join(w.sup, LAUNCH_DIR);
  fs.rmSync(dir, { recursive: true, force: true });
  // A link to a folder that others may read: its mode must not change.
  const shared = path.join(w.base, "synthetic-shared");
  fs.mkdirSync(shared, { mode: 0o755 });
  fs.chmodSync(shared, 0o755);
  fs.symlinkSync(shared, dir);
  const refusal = `Align cannot use ${dir} for its launch files: it is not a folder.`;
  const viaLink = await onSocket(w.d.socketPath!, "POST", "/ui/open", {});
  assert.deepEqual([viaLink.status, viaLink.json], [500, { error: refusal }]);
  assert.equal(fs.statSync(shared).mode & 0o777, 0o755, "the link's target keeps its mode");
  assert.deepEqual(fs.readdirSync(shared), [], "nothing is written through the link");
  // A link that points nowhere: the same plain refusal, never a raw file system error, and nothing is created.
  fs.unlinkSync(dir);
  const nowhere = path.join(w.base, "synthetic-missing");
  fs.symlinkSync(nowhere, dir);
  const dangling = await onSocket(w.d.socketPath!, "POST", "/ui/open", {});
  assert.deepEqual([dangling.status, dangling.json], [500, { error: refusal }]);
  assert.equal(fs.existsSync(nowhere), false);
  // A plain file.
  fs.unlinkSync(dir);
  fs.writeFileSync(dir, "synthetic");
  fs.chmodSync(dir, 0o644);
  const file = await onSocket(w.d.socketPath!, "POST", "/ui/open", {});
  assert.deepEqual([file.status, file.json], [500, { error: refusal }]);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o644);
  // With the name free again, the folder is made private and the open works.
  fs.unlinkSync(dir);
  const l = await w.open();
  assert.equal(fs.lstatSync(dir).isDirectory(), true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(path.dirname(l.launch_file), dir);
});

// ---- What each request on the listener passes --------------------------------------------------------------------------

test("every request passes Host, method, Sec-Fetch-Site, Origin, content type and token, in that order", posixOnly, async (t) => {
  const w = await webDaemon(t);
  const l = await w.open();
  const token = (await w.session(l.port, l.code)).json.token as string;
  const port = l.port;
  // tok null sends no token.
  const get = (headers: Record<string, string | undefined> = {}, tok: string | null = token) => onWeb(port, "GET", "/ui/state", { ...(tok === null ? {} : { token: tok }), headers });

  const ok = await get();
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.v, 1);
  // A pause pressed here says so in every view (ui/routes.ts UI_PAUSE_REASON).
  const mission = String(seedMission(w.d.ctx.db, { title: "relay-refactor-pressed", updated_at: Date.now() }).mission_id);
  seedSession(w.d.ctx.db, { mission_id: mission, last_active_at: Date.now() });
  assert.equal((await onWeb(port, "POST", `/ui/mission/${mission}/pause`, { token, body: {} })).json.paused, 1);
  assert.equal((await get()).json.missions.find((m: any) => m.id === mission).paused[0].paused_by_label, "paused on the Mission Control page");
  for (const [h, v] of [["cache-control", "no-store"], ["x-content-type-options", "nosniff"], ["referrer-policy", "no-referrer"], ["cross-origin-resource-policy", "same-origin"]]) {
    assert.equal(ok.headers[h], v, h);
  }
  // The token: missing, wrong, or the right one with a different length.
  assert.equal((await get({}, null)).status, 401);
  assert.equal((await get({}, "0".repeat(64))).status, 401);
  assert.equal((await get({}, token.slice(1))).status, 401);
  assert.equal((await get({}, null)).headers["cache-control"], "no-store", "refusals carry the same headers");
  // Host (DNS rebinding): only 127.0.0.1 with this port.
  for (const host of [`localhost:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", `[::1]:${port}`, `attacker.example.test:${port}`]) {
    assert.equal((await get({ host })).status, 403, host);
  }
  // Methods: GET and POST only, and no CORS preflight answer.
  for (const method of ["OPTIONS", "PUT", "DELETE", "PATCH"]) {
    const r = await onWeb(port, method, "/ui/state", { token });
    assert.equal(r.status, 405, method);
    assert.equal(Object.keys(r.headers).some((h) => h.startsWith("access-control-")), false);
  }
  // Sec-Fetch-Site: same-origin only for the API.
  for (const site of ["cross-site", "same-site", "none"]) assert.equal((await get({ "sec-fetch-site": site })).status, 403, site);
  assert.equal((await get({ "sec-fetch-site": undefined })).status, 200, "an older browser that sends none of them");
  // Origin, when sent: exactly this listener's.
  for (const origin of [`http://localhost:${port}`, `http://127.0.0.1:${port + 1}`, `https://127.0.0.1:${port}`, "null", "http://attacker.example.test"]) {
    assert.equal((await get({ origin })).status, 403, origin);
  }
  assert.equal((await get({ origin: undefined })).status, 200);
  // A POST must be JSON: a form or text/plain post (no preflight) never gets through.
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", undefined]) {
    const r = await onWeb(port, "POST", "/ui/fleet/call", { token, body: { on: true }, headers: { "content-type": type } });
    assert.equal(r.status, 415, String(type));
  }
  assert.equal(readFleet(w.db).on_a_call, false);
  const call = await onWeb(port, "POST", "/ui/fleet/call", { token, body: { on: true }, headers: { "content-type": "application/json; charset=utf-8" } });
  assert.equal(call.status, 200, call.text);
  assert.equal(readFleet(w.db).on_a_call, true);
  // The order: a wrong Host is 403 before the method or token; a bad method is 405 before Origin; text/plain is 415
  // before the token.
  assert.equal((await onWeb(port, "OPTIONS", "/ui/state", { headers: { host: `localhost:${port}` } })).status, 403);
  assert.equal((await onWeb(port, "PUT", "/ui/state", { headers: { origin: "http://attacker.example.test" } })).status, 405);
  assert.equal((await onWeb(port, "POST", "/ui/fleet/call", { body: "{}", headers: { "content-type": "text/plain" } })).status, 415);
  // What only the private socket serves, and anything that is not /ui, is not here.
  assert.equal((await onWeb(port, "POST", "/ui/open", { token, body: {} })).status, 404);
  assert.equal((await onWeb(port, "POST", "/ui/close", { token, body: {} })).status, 404);
  for (const p of ["/health", "/", "/hook/claude/PreToolUse", "/mcp", "/uix"]) assert.equal((await onWeb(port, "GET", p, { token })).status, 404, p);
  // A mission's handoff over the web: the packet for a mission with work, and 404 for an unknown mission.
  const id = String(seedMission(w.db, { title: "relay-refactor-web" }).mission_id);
  const s = seedSession(w.db, { mission_id: id, last_active_at: Date.now() - 60_000 });
  seedEvent(w.db, { session_id: s.session_id, ts: Date.now() - 60_000 });
  const handoff = await onWeb(port, "GET", `/ui/mission/${id}/handoff`, { token });
  assert.equal(handoff.status, 200, handoff.text);
  assert.equal(typeof handoff.json.md, "string");
  assert.ok(handoff.json.md.startsWith(`${HANDOFF_HEADER} Mission ${id}, `), handoff.json.md);
  assert.equal(typeof handoff.json.updated_at, "number");
  const unknown = await onWeb(port, "GET", "/ui/mission/ms_00000000000000ff/handoff", { token });
  assert.deepEqual([unknown.status, unknown.json], [404, { error: "No mission with that id." }]);
  // Without the token, no packet.
  assert.equal((await onWeb(port, "GET", `/ui/mission/${id}/handoff`, {})).status, 401);
});

// ---- When the listener closes ------------------------------------------------------------------------------------------

test("the listener closes after idleMs without an authenticated request; a later open starts a new one with a new token", posixOnly, async (t) => {
  // Idle time is read from the UI clock (rt.now), which this test moves by hand, so a slow or loaded machine cannot
  // close the listener early: real time only sets how often the idle check looks (every idleMs at most).
  const clock = fakeClock();
  const idleMs = 200;
  const w = await webDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), idleMs, now: clock.now } });
  const l = await w.open();
  const token = (await w.session(l.port, l.code)).json.token as string;
  // Requests with the token keep it open: 8 of them, each just short of idleMs after the last, 1.5 idle periods of
  // UI time in all, with real pauses long enough for the idle check to run between them.
  for (let i = 0; i < 8; i++) {
    clock.advance(idleMs - 10);
    assert.equal((await onWeb(l.port, "GET", "/ui/state", { token })).status, 200, `request ${i}`);
    await sleep(idleMs / 2);
  }
  assert.deepEqual((await w.health()).ui, { listening: true, port: l.port });
  // Requests without it do not: past idleMs of UI time with none, the next check closes it.
  await onWeb(l.port, "GET", "/ui/state").catch(() => null);
  clock.advance(idleMs - 10);
  await sleep(idleMs * 2);
  assert.deepEqual((await w.health()).ui, { listening: true, port: l.port }, "not yet idle long enough");
  await onWeb(l.port, "GET", "/ui/state").catch(() => null);
  clock.advance(20);
  const until = Date.now() + 10_000;
  while (Date.now() < until && (await w.health()).ui.listening) await sleep(25);
  assert.deepEqual((await w.health()).ui, { listening: false, port: null });
  assert.equal(await refused(l.port), true);
  const next = await w.open();
  const fresh = (await w.session(next.port, next.code)).json.token as string;
  assert.notEqual(fresh, token);
  assert.equal((await onWeb(next.port, "GET", "/ui/state", { token })).status, 401, "the old token is gone");
  assert.equal((await onWeb(next.port, "GET", "/ui/state", { token: fresh })).status, 200);
});

test("align-d's close fails a confirmation still waiting, then closes the listener and removes its launch files", posixOnly, async (t) => {
  const confirm = fakeConfirm({ mode: "touch_id", hold: true });
  const w = await webDaemon(t, { ui: { confirm } });
  const id = String(seedMission(w.db, { title: "relay-refactor-close" }).mission_id);
  const first = await w.open();
  const token = (await w.session(first.port, first.code)).json.token as string;
  const waiting = await onWeb(first.port, "POST", `/ui/mission/${id}/pass`, { token, body: { hours: 2 } });
  assert.equal(waiting.status, 202, waiting.text);
  const live = await w.open();
  assert.equal(fs.existsSync(live.launch_file), true);
  const rt = w.d.ctx.ui!;
  // The person never answers: close does not wait for them.
  const started = Date.now();
  await w.close();
  assert.ok(Date.now() - started < 5_000, `close took ${Date.now() - started} ms`);
  const p = rt.pending.get(waiting.json.pending)!;
  assert.deepEqual([p.status, p.message], ["failed", UI_STOPPED_TEXT]);
  assert.equal(rt.listener, null);
  assert.equal(rt.sessionToken, null);
  assert.equal(await refused(first.port), true);
  assert.equal(fs.existsSync(live.launch_file), false);
  // The answer that comes after the close changes nothing.
  confirm.release();
  await sleep(20);
  assert.equal(p.status, "failed");
});

test("popover DOM renders AFK delta + Copy align back, live Remote Control anchor, Visual Proof Card Copy buttons, and align relay on all active missions", async () => {
  class Node {
    tagName: string;
    className = "";
    type = "";
    href = "";
    target = "";
    rel = "";
    src = "";
    alt = "";
    tabIndex = 0;
    parentNode: Node | null = null;
    childNodes: Node[] = [];
    attrs = new Map<string, string>();
    listeners = new Map<string, (() => void)[]>();
    private own = "";
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    get textContent(): string {
      return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join("") : this.own;
    }
    set textContent(v: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.own = String(v);
    }
    appendChild(c: Node): Node {
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    replaceChildren(...cs: Node[]): void {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.own = "";
      for (const c of cs) this.appendChild(c);
    }
    setAttribute(k: string, v: unknown): void {
      this.attrs.set(k, String(v));
    }
    getAttribute(k: string): string | null {
      return this.attrs.get(k) ?? null;
    }
    addEventListener(type: string, fn: () => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    contains(n: Node | null): boolean {
      for (let x = n; x; x = x.parentNode) if (x === this) return true;
      return false;
    }
    focus(): void {
      /* noop */
    }
    click(): void {
      for (const fn of this.listeners.get("click") ?? []) fn();
    }
    all(): Node[] {
      return [this, ...this.childNodes.flatMap((c) => c.all())];
    }
  }

  const app = new Node("main");
  const live = new Node("p");
  const copied: string[] = [];
  const NOW = Date.UTC(2026, 11, 1, 15, 0, 0);
  const state = {
    v: 1,
    generated_at: NOW,
    offline: false,
    host: { platform: "macos", confirm: "touch_id", version: "0.6.0", service: { guardrails: true, steering: true, wake: true } },
    warnings: [],
    badge: { total: 0, sends: 0, questions: 0, alerts: 0 },
    fleet: {
      on_a_call: false,
      since: null,
      paused_by_call: 0,
      afk_since_ts: NOW - 600_000,
      afk_until_ts: NOW + 1_800_000,
      afk_remote_mission_id: "ms_00000000000000a1",
      afk_delta: {
        verified_lanes: 1,
        ui_screenshots: 1,
        held_actions: 0,
        attention_sessions: 0,
        spend_usd: 1.25,
        unpriced_requests: 0,
        summary: "Since AFK: 1 ready to land, 1 UI screenshot, 0 held sends, 0 needing attention, USD 1.25 spend.",
      },
    },
    claude_devtools_installed: true,
    needs_call: [],
    more_needs_call: 0,
    missions: [
      {
        id: "ms_00000000000000a1",
        title: "ui-mission",
        task: "Polish cards",
        goals: [],
        repo: "~/src/app",
        branch: "lane/ui-1",
        status: "active",
        now: { word: "working", at: NOW - 60_000 },
        harnesses: [{ harness: "claude-code", label: "Claude Code", model: "Sonnet", live: true }],
        verification: { state: "check_passed", check: "npm test", at: NOW - 30_000, tally: null, passed: true },
        pr: null,
        spend_today_usd: 1.25,
        unpriced_today: false,
        mode: null,
        pass_until: null,
        live_sessions: 1,
        paused_sessions: 0,
        paused: [],
        log_only: null,
        remote_url: "https://claude.ai/code/session_syn_dom_1",
        latest_session_id: "ses_dom_1",
        launches: [
          {
            launch_id: "lnch_0123456789abcdef",
            lane_id: "ln_ui-1",
            harness: "claude-code",
            label: "Claude Code",
            recipe: "ui",
            exec_mode: "remote",
            bg_handle: null,
            active: true,
            created_at: NOW - 300_000,
            attach_command: null,
            remote_url: "https://claude.ai/code/session_syn_dom_1",
          },
        ],
        ui_evidence: [
          {
            lane_id: "ln_ui-1",
            lane_name: "ui-1",
            route: "/app/inbox",
            console_errors: 0,
            network_5xx: 0,
            stale: false,
            observed_at: NOW - 20_000,
            screenshot_url: null,
            summary: "Observed 0 console errors and 0 5xx responses.",
            diff_stat: "2 files changed on lane/ui-1 vs main",
          },
        ],
        attention: [],
        actions: [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }],
      },
      {
        id: "ms_00000000000000b2",
        title: "unlaunched-mission",
        task: "Refactor worker",
        goals: [],
        repo: "~/src/worker",
        branch: "main",
        status: "active",
        now: { word: "working", at: NOW - 60_000 },
        harnesses: [{ harness: "codex", label: "Codex", model: null, live: true }],
        verification: { state: "idle", check: null, at: null, tally: null },
        pr: null,
        spend_today_usd: null,
        unpriced_today: false,
        mode: null,
        pass_until: null,
        live_sessions: 1,
        paused_sessions: 0,
        paused: [],
        log_only: null,
        attention: [],
        actions: [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }],
      },
    ],
    more_missions: 0,
    receipts: [],
    resources: null,
    first_steps: [],
    plan_url: null,
  };

  const sandbox: Record<string, unknown> = {
    document: {
      activeElement: null,
      getElementById: (id: string) => (id === "app" ? app : id === "live" ? live : null),
      createElement: (tag: string) => new Node(tag),
      createTextNode: (t: string) => {
        const n = new Node("#text");
        n.textContent = t;
        return n;
      },
    },
    location: { hash: "#c=0123456789abcdef0123456789abcdef" },
    history: { replaceState: () => {} },
    navigator: { clipboard: { writeText: async (text: string) => void copied.push(text) } },
    fetch: async (url: string) => {
      if (url === "/ui/session") {
        const body = { token: "a".repeat(64) };
        return { status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: new Headers() };
      }
      if (url === "/ui/state") {
        return { status: 200, json: async () => state, text: async () => JSON.stringify(state), headers: new Headers() };
      }
      return { status: 404, json: async () => ({}), text: async () => "{}", headers: new Headers() };
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    Date,
    Intl,
    Math,
    JSON,
    Array,
    Object,
    Map,
    Set,
    String,
    Number,
    RegExp,
    Uint8Array,
    btoa,
    console,
  };
  sandbox.window = { ...sandbox, addEventListener: () => {} };
  vm.runInNewContext(POPOVER_SCRIPT, sandbox);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const nodes = app.all();
  const fullText = app.textContent;

  // 1. AFK banner surfaces executive delta summary + Copy button for `align back`.
  assert.match(fullText, /Since AFK: 1 ready to land, 1 UI screenshot/);
  const afkCopy = nodes.find((n) => n.tagName === "BUTTON" && n.getAttribute("data-key") === "copy:afk:back");
  assert.ok(afkCopy, "AFK banner Copy button for align back");
  afkCopy!.click();

  // 2. Clickable "Open in Remote Control" anchor with target="_blank" and rel="noopener noreferrer".
  const anchors = nodes.filter((n) => n.tagName === "A" && n.textContent === "Open in Remote Control");
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].href, "https://claude.ai/code/session_syn_dom_1");
  assert.equal(anchors[0].target, "_blank");
  assert.equal(anchors[0].rel, "noopener noreferrer");

  // 3. Visual Proof Card shows diff_stat and Copy buttons for land, relay, back, and claude-devtools.
  assert.match(fullText, /Diff: 2 files changed on lane\/ui-1 vs main/);
  assert.match(fullText, /Inspect in claude-devtools \(project ~\/src\/app, session ses_dom_1\):/);
  for (const key of [
    "copy:proof:land:ms_00000000000000a1:ln_ui-1",
    "copy:proof:relay:ms_00000000000000a1:ln_ui-1",
    "copy:proof:back:ms_00000000000000a1:ln_ui-1",
    "copy:devtools:proof:ms_00000000000000a1:ln_ui-1",
  ]) {
    const btn = nodes.find((n) => n.tagName === "BUTTON" && n.getAttribute("data-key") === key);
    assert.ok(btn, `missing proof card copy button ${key}`);
    btn!.click();
  }

  // 4. Active mission with NO launches still gets an align relay Copy button (flipping codex -> claude).
  const unlaunchedRelay = nodes.find((n) => n.tagName === "BUTTON" && n.getAttribute("data-key") === "copy:relay:ms_00000000000000b2");
  assert.ok(unlaunchedRelay, "active mission without launches has Copy relay button");
  unlaunchedRelay!.click();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(copied, [
    "align back",
    "align lane land ui-1",
    "align relay ms_00000000000000a1 --to codex",
    "align back",
    "claude-devtools",
    "align relay ms_00000000000000b2 --to claude",
  ]);
});
