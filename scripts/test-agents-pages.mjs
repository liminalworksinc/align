#!/usr/bin/env node
// The Agents, goal hold and Spend pages in a real browser, against a production server on <port>: what a person sees when
// they hold, stop or release after an older sign-in (each way to sign in), which agent is which, who stopped it and why,
// what the menu and the first screen of Spend say, and that open pages follow a change without a reload.
// Mode L with the test identity provider (ALIGN_TEST_IDP=1) on a temp ALIGN_DATA_DIR. The test edits the database only
// where time has to pass: an old sign-in, an old wish, a session not heard from for days.
// Usage: node scripts/test-agents-pages.mjs <port> [--no-build] [words of the parts to run ...]   (from a worktree root)

import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import puppeteer from "puppeteer-core";

const PORT = Number(process.argv[2]);
const ONLY = process.argv.slice(3).filter((a) => !a.startsWith("--"));
if (!Number.isInteger(PORT) || PORT === 3100) {
  console.error("usage: node scripts/test-agents-pages.mjs <port> [--no-build] [parts] (not 3100)");
  process.exit(2);
}
const ROOT = process.cwd();
if (process.env.ALIGN_ALLOW_MAIN_CHECKOUT !== "1") {
  const git = (what) => spawnSync("git", ["-C", ROOT, "rev-parse", what], { encoding: "utf8" });
  const [dir, common] = [git("--git-dir"), git("--git-common-dir")];
  if (dir.status === 0 && common.status === 0 && realpathSync(path.resolve(ROOT, dir.stdout.trim())) === realpathSync(path.resolve(ROOT, common.stdout.trim()))) {
    console.error(`test-agents-pages: refusing the main checkout ${ROOT}; run from a git worktree (or set ALIGN_ALLOW_MAIN_CHECKOUT=1)`);
    process.exit(2);
  }
}
if (spawnSync("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN"]).status === 0) {
  console.error(`test-agents-pages: port ${PORT} is already in use`);
  process.exit(2);
}
const CHROME = process.env.CHROME_PATH || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
const NEXT_BIN = path.join(ROOT, "node_modules/next/dist/bin/next");
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(path.join(os.tmpdir(), "align-agents-pages-"));
const DATA = path.join(TMP, "data");
const DB = path.join(DATA, "v2", "align.sqlite");

let pass = 0;
let fail = 0;
let part = "";
function check(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  [${part}] ${name}${ok ? "" : `  ${(typeof detail === "string" ? detail : JSON.stringify(detail) ?? "").replace(/\s+/g, " ").slice(0, 700)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;
const withDb = (fn) => {
  const d = new DatabaseSync(DB, { timeout: 5000 });
  try {
    return fn(d);
  } finally {
    d.close();
  }
};

// ---- HTTP ----
async function call(method, p, { body, cookie, bearer, origin } = {}) {
  const headers = { connection: "close", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(origin ? { origin } : {}) };
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers, setCookies: res.headers.getSetCookie() };
}
const must = (r, what) => {
  if (r.status < 200 || r.status > 299) throw new Error(`${what}: ${r.status} ${r.text.slice(0, 300)}`);
  return r.json;
};
const cookieOf = (setCookies) =>
  setCookies
    .map((c) => c.split(";")[0])
    .filter((c) => !/=$/.test(c))
    .join("; ");
const as = (u, method, p, body) => call(method, p, { cookie: u.cookie, body });

// ---- people, computers, sessions ----
async function signUp(name, email) {
  const r = await call("POST", "/api/v2/auth/sign-up/email", { origin: BASE, body: { name, email, password: `pw-${email}` } });
  return { id: must(r, `sign-up ${email}`).user.id, name, email, password: `pw-${email}`, cookie: cookieOf(r.setCookies) };
}
/** Make every sign-in of this person look `minutes` old. */
const ageSignIns = (u, minutes) => withDb((d) => d.prepare("UPDATE ba_session SET createdAt = ? WHERE userId = ?").run(iso(minutes * MIN), u.id).changes);
const secretOf = (dev) => Buffer.from(dev.secret, "base64url");
async function pair(u, ws, name) {
  const { publicKey } = generateKeyPairSync("ed25519");
  const a = must(await call("POST", "/api/v2/device/authorize", { body: { device_name: name, public_key: publicKey.export({ format: "jwk" }).x } }), "authorize");
  must(await as(u, "POST", "/api/v2/device/approve", { user_code: a.user_code, workspace_ids: [ws] }), "approve");
  const t = must(await call("POST", "/api/v2/device/token", { body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: a.device_code } }), "token");
  return { user: u, id: t.device_id, access: t.access_token, secret: randomBytes(32).toString("base64url") };
}
/** One shared session on a goal, with one priced request `heard` ms ago. */
async function share(dev, ws, native, { goal = null, app = "claude-code", folder = "importer", heard = MIN, micros = 1_000_000, tokens = 1000 } = {}) {
  const key = createHmac("sha256", secretOf(dev)).update(`${ws}\0${app}\0${native}`).digest("base64url");
  const S = `/api/v2/workspaces/${ws}/sessions/${key}`;
  const epoch = `ep_${randomBytes(18).toString("base64url")}`;
  const started = iso(heard + 5 * MIN);
  must(await call("PUT", S, { bearer: dev.access, body: { harness: app, started_at: started, repo_key: createHash("sha256").update(folder).digest("base64url"), repo_alias: folder } }), "session");
  must(await call("POST", `${S}/epochs`, { bearer: dev.access, body: { epoch_id: epoch, goal_id: goal, starts_at: started, root_turn: null, cause: "manual" } }), "epoch");
  const s = { dev, ws, key, epoch, S, goal };
  await spend(s, { micros, tokens, at: heard });
  // Shared just now is news too: as if it had been shared then.
  withDb((d) => d.prepare("UPDATE v2_sessions SET created_at = ?, updated_at = ? WHERE session_key = ?").run(started, iso(heard), key));
  return s;
}
const spend = async (s, { micros = 1_000_000, tokens = 1000, at = 0 } = {}) =>
  must(
    await call("POST", `${s.S}/usage`, { bearer: s.dev.access, body: { rows: [{ request_key: randomBytes(32).toString("base64url"), ts: iso(at), epoch_id: s.epoch, model: "claude-sonnet-4-5", query_source: "main", input: tokens, output: 0, cache_read: 5_000_000, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0, basis: "estimated_list_usd", est_list_usd_micros: micros, price_table_version: "2026-10-01", source: "otel" }] } }),
    "usage",
  );
/** What the session's computer reports about the newest directive of this kind it was sent. */
async function receipt(s, kind, state) {
  const all = must(await call("GET", "/api/v2/directives?cursor=0", { bearer: s.dev.access }), "directives").directives;
  const d = all.filter((x) => x.kind === kind && JSON.stringify(x).includes(s.key)).at(-1);
  if (!d) throw new Error(`no ${kind} directive for the session`);
  return must(await call("POST", `/api/v2/directives/${d.id}/receipts`, { bearer: s.dev.access, body: { session_key: s.key, state, at: iso() } }), `receipt ${state}`);
}

// ---- the server and a provider that signs one person in ----
const provider = { id: "tp-oli", email: "oli@example.test", name: "Oli Provider" };
const stub = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const json = (o) => (res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
  if (u.pathname === "/authorize") {
    const to = new URL(u.searchParams.get("redirect_uri"));
    to.searchParams.set("code", "stub-code");
    to.searchParams.set("state", u.searchParams.get("state") ?? "");
    res.writeHead(302, { location: to.href });
    return res.end();
  }
  if (u.pathname === "/token") return req.resume().on("end", () => json({ access_token: "stub-access", refresh_token: "stub-refresh", token_type: "Bearer", expires_in: 3600, scope: "email" }));
  if (u.pathname === "/userinfo") return json({ ...provider, email_verified: true });
  res.writeHead(404);
  res.end();
});
let server = null;
async function start() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(ALIGN_|HOSTED$|AI_GATEWAY_API_KEY$|BETTER_AUTH_|GOOGLE_|GITHUB_)/.test(k)) delete env[k];
  Object.assign(env, { ALIGN_DATA_DIR: DATA, ALIGN_TEST_IDP: "1", ALIGN_TEST_OAUTH_URL: `http://127.0.0.1:${stub.address().port}`, ALIGN_V3_RELAY: "1", NEXT_TELEMETRY_DISABLED: "1" });
  server = spawn(process.execPath, [NEXT_BIN, "start", "-H", "127.0.0.1", "-p", String(PORT)], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"], detached: true });
  let err = "";
  let exited = false;
  server.stderr.on("data", (c) => (err += c));
  server.on("exit", () => (exited = true));
  for (let i = 0; i < 800 && !exited; i++) {
    if ((await call("GET", "/api/v2/health").catch(() => null))?.status === 200) return;
    await sleep(150);
  }
  throw new Error(`server did not start: ${err.slice(-400)}`);
}
function stop() {
  if (server?.pid) {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {}
  }
  server = null;
}

// ---- the browser ----
let browser = null;
/** Every error a page logged that no check expects. */
const pageErrors = [];
async function open(u, p, { width = 1440, height = 900, base = BASE, dialogs = [] } = {}) {
  const ctx = await browser.createBrowserContext();
  if (u) await ctx.setCookie(...u.cookie.split("; ").map((c) => ({ name: c.slice(0, c.indexOf("=")), value: c.slice(c.indexOf("=") + 1), domain: new URL(base).hostname, path: "/", httpOnly: true, sameSite: "Lax" })));
  const page = await tabIn(ctx, { width, height });
  page.on("dialog", (d) => (dialogs.push(d.type()), void d.accept()));
  if (p) await go(page, p, base);
  return page;
}
/** One more tab of a window. It takes the screen: the tab that was there is hidden. */
async function tabIn(ctx, { width = 1440, height = 900 } = {}) {
  const page = await ctx.newPage();
  await page.setViewport({ width, height, isMobile: width < 640, hasTouch: width < 640 });
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));
  return page;
}
/** Answer some of a page's requests in the server's place: `rule` gives a status, "away" for a server that can't be
 *  reached, "slow" for one that takes its time, or nothing. */
async function between(page, rule) {
  await page.setRequestInterception(true);
  page.on("request", (r) => {
    const a = rule(r.url().replace(BASE, ""));
    if (a === "away") void r.abort("connectionrefused");
    else if (a === "slow") setTimeout(() => void r.continue(), 700);
    else if (a) void r.respond({ status: a, contentType: "application/json", body: JSON.stringify({ error: "server_error", message: "Something went wrong." }) });
    else void r.continue();
  });
}
/** A page that has no live stream: what others do shows after an action or a reload. */
async function openStill(u, p) {
  const page = await open(u, null);
  await between(page, (to) => /\/stream(\?|$)/.test(to) && 429);
  await go(page, p);
  return page;
}
/** Open a page and wait until its live stream is on: it opens once the page's own reads have been quiet for a second. */
async function openLive(u, p) {
  const page = await open(u, null);
  await goLive(page, p);
  return page;
}
async function goLive(page, p) {
  await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/stream"), { timeout: 20_000 }), go(page, p)]);
  await sleep(300);
}
/** Open an address and wait until the page answers a press: what the server sent is on screen before React runs it. */
async function go(page, p, base = BASE) {
  await page.goto(base + p, { waitUntil: "networkidle2", timeout: 60_000 });
  await until(page, () => Object.keys(document.querySelector("main") ?? {}).some((k) => k.startsWith("__react")));
}
const shut = (page) => page.browserContext().close();
const text = (page, sel = "main") => page.evaluate((s) => document.querySelector(s)?.innerText ?? "", sel);
const until = (page, fn, ...args) =>
  page
    .waitForFunction(fn, { timeout: 15_000, polling: 100 }, ...args)
    .then(() => true)
    .catch(() => false);
const says = (page, sel, words) => until(page, (s, w) => [...document.querySelectorAll(s)].some((e) => e.innerText.includes(w)), sel, words);
/** Press the first visible button or link with this accessible name (or that starts with it), as a person does. */
async function press(page, name, within = "body") {
  const h = await page.evaluateHandle(
    (n, w) => {
      const nameOf = (e) => (e.getAttribute("aria-label") ?? e.innerText ?? "").trim();
      const seen = [...(document.querySelector(w)?.querySelectorAll("button, a[href], summary, [role=radio]") ?? [])].filter((e) => e.getClientRects().length > 0);
      return seen.find((e) => nameOf(e) === n || e.innerText?.trim() === n) ?? seen.find((e) => nameOf(e).startsWith(n)) ?? null;
    },
    name,
    within,
  );
  const el = h.asElement();
  if (!el) throw new Error(`nothing to press called "${name}" in ${within}: ${(await text(page, within)).slice(0, 300)}`);
  await el.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await el.click();
}
/** All of it is in the window. */
const inView = (page, sel) =>
  until(
    page,
    (s) => {
      const r = document.querySelector(s)?.getBoundingClientRect();
      return !!r && r.top >= 0 && r.bottom <= innerHeight;
    },
    sel,
  );
const focus = (page) => page.evaluate(() => (document.activeElement === document.body ? "BODY" : (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.innerText ?? "").trim() || document.activeElement?.tagName));
const status = "[data-action-status]";
/** From now on, what a screen reader is told: the words that come into a live region that is on. */
const listen = (page) =>
  page.evaluate(() => {
    const had = new WeakMap();
    const look = () => {
      for (const e of document.querySelectorAll("[role=status], [role=alert], [aria-live]")) {
        const words = e.innerText.replace(/\s+/g, " ").trim();
        if (words && had.get(e) !== words && e.getAttribute("aria-live") !== "off") window.heard.push(words);
        had.set(e, words);
      }
    };
    window.heard = [];
    look();
    window.heard = [];
    new MutationObserver(look).observe(document.body, { childList: true, characterData: true, subtree: true });
  });
const heard = (page, words) => page.evaluate((w) => window.heard.filter((x) => x.includes(w)).length, words);
/** The menu's current items. The page a person came from stays in the document, hidden. */
const current = (page) => page.$$eval('nav [aria-current="page"]', (e) => e.filter((x) => x.getClientRects().length > 0).map((x) => x.innerText.replace(/\s+/g, " ").trim()));
/** The sign-in page, with the test identity provider's password. */
async function signInWithPassword(page, u) {
  // On screen, and run by React: a tab that has just opened has neither yet.
  await until(page, () => ((e) => !!e?.getClientRects().length && Object.keys(e).some((k) => k.startsWith("__react")))(document.querySelector('#test-idp input[type="password"]')));
  await page.$eval('#test-idp input[type="email"]', (e) => e.select());
  await page.type('#test-idp input[type="email"]', u.email);
  await page.type('#test-idp input[type="password"]', u.password);
  await page.click("#test-idp button[type=submit]");
}

/** Oli, signed in a moment ago: he has no password, the provider is his only way in. */
async function byProvider() {
  const start = await call("POST", "/api/v2/auth/sign-in/social", { origin: BASE, body: { provider: "align-test", callbackURL: "/app" } });
  const at = new URL((await fetch(must(start, "social").url, { redirect: "manual" })).headers.get("location"));
  return cookieOf((await call("GET", at.pathname + at.search, { cookie: cookieOf(start.setCookies) })).setCookies);
}

const parts = [];
const run = (name, fn) => parts.push([name, fn]);

// ======== the fixture ========
let F;
async function fixture() {
  const ona = await signUp("Ona Owner", "ona@example.test");
  const len = await signUp("Len Lead", "len@example.test");
  const mia = await signUp("Mia Member", "mia@example.test");
  const vic = await signUp("Vic Viewer", "vic@example.test");
  const oli = { name: provider.name, email: provider.email, cookie: await byProvider() };
  oli.id = must(await as(oli, "GET", "/api/v2/me"), "me").user?.id ?? withDb((d) => d.prepare("SELECT id FROM ba_user WHERE email = ?").get(oli.email).id);
  const ws = must(await as(ona, "POST", "/api/v2/workspaces", { name: "Agents pages" }), "workspace").id;
  const A = `/api/v2/workspaces/${ws}`;
  const team = must(await as(ona, "POST", `${A}/teams`, { name: "Core" }), "team").id;
  for (const [u, role, team_role] of [[len, "member", "lead"], [mia, "member", "member"], [vic, "viewer", null], [oli, "owner", null]]) {
    const inv = must(await as(ona, "POST", `${A}/invites`, { email: u.email, role, ...(team_role ? { team_id: team, team_role } : {}) }), "invite");
    must(await as(u, "POST", `/api/v2/invites/${inv.token}/accept`, {}), "accept");
  }
  const goal = async (u, title, extra = {}) => must(await as(u, "POST", `${A}/goals`, { title, team_id: team, ...extra }), title);
  const importer = await goal(len, "Ship the importer", { target_share: 30, measures: [{ text: "Rows a second", target: "500" }] });
  const payments = await goal(len, "Keep payments up", { target_share: 40 });
  const quiet = must(await as(mia, "POST", `${A}/goals`, { title: "Mia's quiet plan", visibility: "private" }), "private goal");
  const miaPc = await pair(mia, ws, "Mia's laptop");
  const lenPc = await pair(len, ws, "Len's laptop");
  const s = {
    claude: await share(miaPc, ws, "claude", { goal: importer.id, folder: "importer", heard: 2 * MIN, micros: 12_000_000, tokens: 6000 }),
    codex: await share(lenPc, ws, "codex", { goal: importer.id, app: "codex", folder: "importer-tests", heard: 4 * MIN, micros: 3_000_000, tokens: 1000 }),
    late: await share(miaPc, ws, "late", { goal: payments.id, app: "gemini-cli", folder: "payments", heard: 3 * 60 * MIN, micros: 2_000_000, tokens: 2000 }),
    hidden: await share(miaPc, ws, "hidden", { goal: quiet.id, app: "cursor", folder: "notes", heard: 6 * MIN, micros: null, tokens: 500 }),
    old: await share(lenPc, ws, "old", { goal: payments.id, folder: "payments-old", heard: 3 * DAY, micros: 5_000_000, tokens: 500 }),
    free: await share(miaPc, ws, "free", { goal: null, folder: "scratch", heard: 50 * MIN, micros: 1_000_000, tokens: 1000 }),
  };
  return { ona, len, mia, vic, oli, ws, A, W: `/app/w/${ws}`, team, importer, payments, quiet, miaPc, lenPc, s };
}
/** Read by somebody who stays signed in. */
const holdOf = async (g) => must(await as(F.ona, "GET", `${F.A}/goals/${g.id}/hold`), "hold");
const release = async (g) => call("DELETE", `${F.A}/goals/${g.id}/hold`, { cookie: (await fresh(F.ona)).cookie });
/** The same person, signed in a moment ago, in another browser. */
async function fresh(u) {
  const r = await call("POST", "/api/v2/auth/sign-in/email", { origin: BASE, body: { email: u.email, password: u.password } });
  must(r, `sign-in ${u.email}`);
  return { ...u, cookie: cookieOf(r.setCookies) };
}

// ======== hold and release after an older sign-in ========
/** Type a reason, press Hold with a sign-in 20 minutes old, and stop at the page that says it is not done yet. */
async function askToHold(page, u, g, reason) {
  ageSignIns(u, 20);
  await press(page, `Hold: ${g.title}`);
  await page.waitForSelector("[data-hold-form] input");
  await page.type("[data-hold-form] input", reason);
  await press(page, "Hold", "[data-hold-form]");
  return says(page, "[data-hold-form]", "Not on hold yet.");
}
async function finished(page, u, g, reason, way) {
  const told = await says(page, status, "On hold, as you asked before you signed in again");
  const h = (await holdOf(g)).held;
  check(
    `${way}: the hold finishes by itself after the new sign-in, on the goal page, with the reason, and the page says so`,
    told && h?.held_by.id === u.id && h.reason === reason && new URL(page.url()).pathname === `${F.W}/goals/${g.id}` && (await page.evaluate(() => localStorage.getItem("align.wish"))) === null,
    { told, h, url: page.url(), status: await text(page, status), page: (await text(page)).slice(0, 400) },
  );
  const line = await until(page, (s) => document.activeElement?.matches(s), status);
  const banner = await inView(page, "[data-hold-banner]");
  await page.keyboard.press("Tab");
  check(`${way}: the keyboard is on that line, the banner is in the window, and one Tab further is Release`, line && banner && (await focus(page)) === `Release: ${g.title}`, [line, banner, await focus(page)]);
  await release(g);
}

run("hold", async () => {
  const { len, importer: g, W } = F;
  const u = await fresh(len);
  const page = await open(u, `${W}/goals/${g.id}`);
  const y = await page.evaluate(() => document.querySelector('button[aria-label^="Hold: "]')?.getBoundingClientRect().top + scrollY);
  check("the goal page has its Hold control in the first screen", y > 0 && y < 600, y);
  check("a hold with an older sign-in is not done, and the page says so with the reason still in the field", (await askToHold(page, u, g, "Wrong table. Wait.")) && (await holdOf(g)).held === null && (await page.$eval("[data-hold-form] input", (e) => e.value)) === "Wrong table. Wait.", await text(page, "[data-hold-form]"));
  await press(page, "Cancel", "[data-hold-form]");
  check("Cancel closes it, with nothing held and the keyboard on Hold", (await until(page, (t) => !document.querySelector("[data-hold-form]") && document.activeElement?.getAttribute("aria-label") === t, `Hold: ${g.title}`)) && (await holdOf(g)).held === null, await focus(page));
  await press(page, `Hold: ${g.title}`);
  await press(page, "Hold", "[data-hold-form]");
  await says(page, "[data-hold-form]", "Not on hold yet.");
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Sign in again")]);
  await signInWithPassword(page, len);
  await finished(page, len, g, "Wrong table. Wait.", "password");
  await shut(page);
  const phone = await open(await fresh(len), `${W}/goals/${g.id}`, { width: 390, height: 844 });
  await askToHold(phone, len, g, "From a phone");
  await Promise.all([phone.waitForNavigation({ waitUntil: "networkidle2" }), press(phone, "Sign in again")]);
  await signInWithPassword(phone, len);
  await finished(phone, len, g, "From a phone", "password, on a phone");
  await shut(phone);
});

run("hold by email code", async () => {
  const { len, payments: g, W } = F;
  // An account made with the test password has an unverified address, which a code can't sign in to.
  withDb((d) => d.prepare("UPDATE ba_user SET emailVerified = 1 WHERE id = ?").run(len.id));
  const u = await fresh(len);
  const page = await open(u, `${W}/goals/${g.id}`);
  await askToHold(page, u, g, "Card provider is down");
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Sign in again")]);
  must(await call("POST", "/api/v2/auth/email-otp/send-verification-otp", { origin: BASE, body: { email: len.email, type: "sign-in" } }), "send a code");
  const link = new URL(/https?:\/\/\S+/.exec(readFileSync(path.join(DATA, "v2", "sign-in.txt"), "utf8"))[0]);
  // The link in the message carries no way back: it opens the sign-in page with the code filled in.
  await go(page, link.pathname + link.search);
  await until(page, () => document.querySelector("#email-code button[type=submit]")?.disabled === false);
  await press(page, "Sign in", "#email-code");
  await finished(page, len, g, "Card provider is down", "email code, from the link in the message");
  await shut(page);
});

run("hold by provider", async () => {
  const { oli, importer: g, W } = F;
  const page = await open(oli, `${W}/goals/${g.id}`);
  await askToHold(page, oli, g, "Provider sign-in");
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Sign in again")]);
  // What the Google and GitHub buttons do (app/app/sign-in/view.tsx), with the test provider.
  await Promise.all([
    page.waitForNavigation({ waitUntil: "networkidle2" }),
    page.evaluate(async () => {
      const next = new URL(location.href).searchParams.get("next");
      const r = await fetch("/api/v2/auth/sign-in/social", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "align-test", callbackURL: next }) });
      location.assign((await r.json()).url);
    }),
  ]);
  await finished(page, oli, g, "Provider sign-in", "a provider such as Google or GitHub");
  await shut(page);
});

run("hold by passkey", async () => {
  // WebAuthn needs a domain name, so this browser is at localhost, with a virtual authenticator.
  const LB = `http://localhost:${PORT}`;
  const { ona, importer: g, W } = F;
  const u = await fresh(ona);
  const page = await open(u, null, { base: LB });
  const cdp = await page.createCDPSession();
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await go(page, "/app/account", LB);
  await page.type('main input[maxlength="100"]:not([aria-label])', "Test passkey");
  await press(page, "Add a passkey", "main");
  await until(page, () => document.body.innerText.includes("Test passkey"));
  await go(page, `${W}/goals/${g.id}`, LB);
  await askToHold(page, u, g, "Passkey sign-in");
  await press(page, "Sign in again");
  // The authenticator answers the email field's passkey offer, so the page signs in by itself.
  await finished(page, ona, g, "Passkey sign-in", "passkey");
  await shut(page);
});

run("a wish of someone else, or an old one", async () => {
  const { ona, len, mia, importer: g, W, A } = F;
  const u = await fresh(len);
  const page = await open(u, `${W}/goals/${g.id}`);
  await askToHold(page, u, g, "Len's reason");
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Sign in again")]);
  await signInWithPassword(page, mia);
  await until(page, () => location.pathname.startsWith("/app/w/"));
  await sleep(1500);
  check("another person signs in on the same computer: nothing is held, and the wish is forgotten", (await holdOf(g)).held === null && (await page.evaluate(() => localStorage.getItem("align.wish"))) === null, await text(page, status));
  await shut(page);
  const again = await fresh(len);
  const late = await open(again, `${W}/goals/${g.id}`);
  await askToHold(late, again, g, "Too late");
  await Promise.all([late.waitForNavigation({ waitUntil: "networkidle2" }), press(late, "Sign in again")]);
  await late.evaluate(() => {
    const k = JSON.parse(localStorage.getItem("align.wish"));
    localStorage.setItem("align.wish", JSON.stringify({ ...k, at: Date.now() - 11 * 60_000 }));
  });
  await signInWithPassword(late, len);
  await until(late, () => location.pathname.includes("/goals/"));
  await sleep(1500);
  check("a wish older than ten minutes is forgotten", (await holdOf(g)).held === null && (await late.evaluate(() => localStorage.getItem("align.wish"))) === null, await text(late, status));
  await shut(late);
  const both = await fresh(len);
  const second = await open(both, `${W}/goals/${g.id}`);
  await askToHold(second, both, g, "Me too");
  await Promise.all([second.waitForNavigation({ waitUntil: "networkidle2" }), press(second, "Sign in again")]);
  must(await as(await fresh(ona), "PUT", `${A}/goals/${g.id}/hold`, { reason: "First" }), "hold");
  await signInWithPassword(second, len);
  const hers = await says(second, "[data-hold-banner]", "Ona Owner put its agents on hold");
  check("when someone else held the goal meanwhile, the page says whose hold it is and that this reason was not added", hers && (await says(second, status, `Ona Owner already has “${g.title}” on hold. Your reason was not added.`)), [hers, await text(second, status)]);
  await release(g);
  await go(second, `${W}/goals/${g.id}`);
  await sleep(1500);
  check("and the wish does not hold it again right after their release", (await holdOf(g)).held === null && (await second.evaluate(() => localStorage.getItem("align.wish"))) === null, await text(second, status));
  await shut(second);
});

run("someone else was first", async () => {
  const { ona, oli, len, importer: g, s, W, A } = F;
  const lead = await openStill(await fresh(len), `${W}/goals/${g.id}`);
  must(await as(await fresh(ona), "PUT", `${A}/goals/${g.id}/hold`, { reason: "Wrong table." }), "hold");
  await press(lead, `Hold: ${g.title}`);
  await lead.waitForSelector("[data-hold-form] input");
  await lead.type("[data-hold-form] input", "My own reason");
  await press(lead, "Hold", "[data-hold-form]");
  const told = await says(lead, status, `Ona Owner already has “${g.title}” on hold. Your reason was not added.`);
  const h = (await holdOf(g)).held;
  check("a Hold on a goal somebody else has on hold says so, and that this reason was not added", told && h.held_by.id === ona.id && h.reason === "Wrong table.", [await text(lead, status), h]);
  await shut(lead);
  await release(g);

  await spend(s.claude);
  const key = s.claude.key;
  const owner = await openStill({ ...oli, cookie: await byProvider() }, `${W}/sessions`);
  const first = must(await as(await fresh(ona), "POST", `${A}/sessions/${key}/stop`, { reason: "Wrong database." }), "stop");
  const written = () => withDb((d) => [d.prepare("SELECT COUNT(*) AS n FROM v2_directives WHERE ws_id = ? AND kind = 'stop'").get(F.ws).n, d.prepare("SELECT COUNT(*) AS n FROM v2_audit WHERE ws_id = ? AND action = 'session.agent_stopped'").get(F.ws).n].join());
  const before = written();
  await press(owner, "Stop agent: Mia Member's Claude Code in importer");
  await owner.type("[data-stop-form] input", "Another reason");
  await press(owner, "Stop agent", "[data-stop-form]");
  const said = await says(owner, status, "Ona Owner had already stopped Mia Member's Claude Code in importer. Your reason was not added.");
  const row = await text(owner, `[data-session-row="${key}"]`);
  check("a second Stop says who had already stopped the agent, and their name and reason stay", said && /Ona Owner pressed Stop, .+ Reason: Wrong database\./.test(row) && written() === before, [await text(owner, status), row, before, written()]);
  const again = must(await as({ cookie: await byProvider() }, "POST", `${A}/sessions/${key}/stop`, { reason: "Another reason" }), "second stop");
  check("its answer is the first stop", again.directive_id === first.directive_id && again.agent_stopped === true && again.already?.by.id === ona.id && again.already.reason === "Wrong database." && first.already === undefined, [first, again]);
  await shut(owner);
  must(await as(await fresh(ona), "POST", `${A}/sessions/${key}/resume`, {}), "resume");
});

run("hold again, from another page", async () => {
  const { len, importer: g, W, A } = F;
  const u = await fresh(len);
  must(await as(u, "PUT", `${A}/goals/${g.id}/hold`, { reason: "First" }), "hold");
  let slow = false;
  const page = await open(u, null);
  await between(page, (to) => slow && to === `${A}/holds` && "slow");
  await go(page, `${W}/goals/${g.id}`);
  await says(page, "[data-hold-banner]", "You put its agents on hold");
  // The goal page stays in the document with its banner, hidden.
  await press(page, "Agents", "nav");
  await until(page, () => location.pathname.endsWith("/sessions") && [...document.querySelectorAll("[data-hold-goal], [data-hold-banner]")].some((e) => e.getClientRects().length > 0 && e.closest("main")?.innerText.includes("Agents")));
  await press(page, `Release: ${g.title}`);
  await says(page, status, "Released: ");
  await until(page, (t) => [...document.querySelectorAll("button")].some((b) => b.getAttribute("aria-label") === t && b.getClientRects().length > 0), `Hold: ${g.title}`);
  await page.setViewport({ width: 320, height: 480 });
  slow = true;
  await press(page, `Hold: ${g.title}`);
  await until(page, () => document.activeElement?.closest("[data-hold-form]"));
  await page.keyboard.press("Enter");
  await says(page, status, "On hold: ");
  const inSight = await until(page, () => {
    const banner = [...document.querySelectorAll("[data-hold-banner]")].find((e) => e.getClientRects().length > 0);
    return !!banner && ["strong", "[data-hold-agents]", 'button[aria-label^="Release: "]'].every((s) => {
      const e = banner.querySelector(s);
      const r = e?.getClientRects()[0];
      return !!r && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
  });
  await until(page, (s) => document.activeElement?.matches(s) && document.activeElement.textContent, status);
  await page.keyboard.press("Tab");
  check("the banner that is on screen comes into view, and the keyboard goes on at it", inSight && (await until(page, (t) => document.activeElement?.getAttribute("aria-label") === t, `Release: ${g.title}`)), [inSight, await focus(page), page.url()]);
  await shut(page);
  await release(g);
});

run("a hold that can't be read", async () => {
  const { len, importer: g, W, A } = F;
  const u = await fresh(len);
  must(await as(u, "PUT", `${A}/goals/${g.id}/hold`, { reason: "Unread" }), "hold");
  for (const [where, p, read, words, mark, back] of [
    ["the goal page", `/goals/${g.id}`, `/goals/${g.id}/hold`, "Align could not read whether this goal is on hold.", "[data-hold-banner]", "You put its agents on hold"],
    ["Agents", "/sessions", "/holds", "Align could not read which goals are on hold.", "[data-hold-banner]", "You put its agents on hold"],
    ["Goals", "/goals", "/holds", "Align could not read which goals are on hold.", `[data-held-goal="${g.id}"]`, "On hold"],
  ]) {
    let broken = true;
    const page = await open(u, null);
    await between(page, (to) => broken && to === A + read && 500);
    await go(page, W + p);
    const told = await says(page, "main", words);
    broken = false;
    if (told) await press(page, "Try again", "main");
    check(`${where} says so, and Try again brings it`, told && (await says(page, mark, back)), (await text(page)).slice(0, 400));
    await shut(page);
  }
  await release(g);
});

run("Align can't be reached", async () => {
  const { len, mia, team, importer: g, W, A } = F;
  const u = await fresh(len);
  must(await as(u, "PUT", `${A}/teams/${team}/budget`, { amount_usd: 10 }), "budget");
  let away = false;
  const page = await open(u, null);
  await between(page, (to) => away && to.startsWith("/api/") && "away");
  await go(page, `${W}/goals/${g.id}`);
  await press(page, `Hold: ${g.title}`);
  await page.waitForSelector("[data-hold-form] input");
  await page.type("[data-hold-form] input", "Wrong table");
  away = true;
  await press(page, "Hold", "[data-hold-form]");
  check("a Hold that got no answer says so in plain words, and keeps the reason", (await says(page, "[data-hold-form]", "Not on hold yet. Align could not be reached. Try again.")) && (await page.$eval("[data-hold-form] input", (e) => e.value)) === "Wrong table", await text(page, "[data-hold-form]"));
  away = false;
  await go(page, `${W}/spend`);
  await press(page, "Change budget", "#team-budget");
  const amount = '[data-budget-form] [name="amount"]';
  await page.waitForSelector(amount);
  await page.$eval(amount, (e) => e.select());
  await page.keyboard.press("Backspace");
  await page.type(amount, "4321");
  away = true;
  await press(page, "Save budget");
  const told = await says(page, "main", "Align could not be reached. Try again.");
  await sleep(1500);
  const kept = await page.$eval(amount, (e) => e.value).catch(() => "no form");
  const at = await focus(page);
  check("a budget form stays, with its amount, while Align can't be reached, and the keyboard is on the words that say so", told && kept === "4321" && at === "Not recorded. Align could not be reached. Try again.", [told, kept, at, (await text(page, "#team-budget")).slice(0, 400)]);
  const words = (await text(page)).replace(/\s+/g, " ");
  check("what could not be read says so beside its Try again, once", words.includes("Align could not be reached. Try again") && !words.includes("Try again. Try again"), words.slice(0, 600));
  away = false;
  if (kept === "4321") await press(page, "Save budget");
  check("and saves it once it can", await says(page, "#team-budget", "$4321.00"), await text(page, "#team-budget"));
  // The same for the form on somebody's budget request.
  const month = new Date().toISOString().slice(0, 7);
  const r = must(await as(await fresh(mia), "POST", `${A}/teams/${team}/budget-requests`, { amount_usd: 5, reason: "One more review" }), "budget request");
  await go(page, `${W}/spend?team=${team}&month=${month}&request=${r.id}`);
  const why = '[data-budget-decline] [name="reason"]';
  await page.waitForSelector(why);
  await page.type(why, "Wait for next month");
  away = true;
  await press(page, "Decline budget request");
  const refused = await says(page, "[data-budget-request]", "Not recorded. Align could not be reached. Try again.");
  await sleep(1500);
  const reason = await page.$eval(why, (e) => e.value).catch(() => "no form");
  check("so does the reason for declining a budget request", refused && reason === "Wait for next month", [refused, reason]);
  away = false;
  must(await as(await fresh(mia), "POST", `${A}/budget-requests/${r.id}/withdraw`, { revision: r.revision }), "withdraw");
  await shut(page);
});

/** The sign-in a page was opened with ends: signed out elsewhere, or simply too old. */
const endSignIn = (u) => withDb((d) => d.prepare("DELETE FROM ba_session WHERE id = (SELECT id FROM ba_session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1)").run(u.id));
run("a sign-in that ended", async () => {
  const { ona, len, importer: g, s, W } = F;
  const stops = () => withDb((d) => d.prepare("SELECT d.hold_json, s.agent_stopped FROM v2_directives d JOIN v2_sessions s ON s.session_key = ? WHERE d.ws_id = ? AND d.kind = 'stop' ORDER BY d.seq DESC LIMIT 1").get(s.claude.key, F.ws));
  const page = await open(await fresh(ona), `${W}/sessions`, { width: 390, height: 844 });
  await press(page, "Stop agent: Mia Member's Claude Code in importer");
  await page.type("[data-stop-form] input", "Wrong table. Wait.");
  endSignIn(ona);
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Stop agent", "[data-stop-form]")]);
  await signInWithPassword(page, ona);
  const told = await says(page, status, "Stop sent to Mia Member's Claude Code in importer, as you asked before you signed in again.");
  check("a Stop finishes by itself after the new sign-in, with its reason, and the page says so", told && stops()?.agent_stopped === 1 && JSON.parse(stops().hold_json).reason === "Wrong table. Wait.", [await text(page, status), stops()]);
  const line = await until(page, (s) => document.activeElement?.matches(s), status);
  const row = `[data-session-row="${s.claude.key}"]`;
  const seen = await until(page, (sel) => (document.querySelector(sel)?.getBoundingClientRect().top ?? -1) >= 0 && document.querySelector(sel).getBoundingClientRect().top < innerHeight / 2, row);
  await page.keyboard.press("Tab");
  check("the agent's row is in the window, and the keyboard goes on in it", line && seen && (await page.evaluate((sel) => !!document.activeElement?.closest(sel), row)), [line, seen, await focus(page)]);
  endSignIn(ona);
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Resume agent: Mia Member's Claude Code in importer")]);
  await signInWithPassword(page, ona);
  const offered = await says(page, "main", "Not resumed yet. Press Resume agent to finish.");
  check("a Resume is offered again, with the keyboard on it, and never pressed for the person", offered && stops().agent_stopped === 1 && (await focus(page)) === "Resume agent: Mia Member's Claude Code in importer", [await focus(page), stops()]);
  await page.keyboard.press("Enter");
  check("one press then finishes it", (await says(page, status, "Resume sent to Mia Member's Claude Code in importer.")) && stops().agent_stopped === 0, await text(page, status));
  await shut(page);

  const goal = await open(await fresh(len), `${W}/goals/${g.id}`);
  await goal.type("#send-request textarea", "Commit what you have.");
  endSignIn(len);
  await Promise.all([goal.waitForNavigation({ waitUntil: "networkidle2" }), press(goal, "Send", "#send-request")]);
  await signInWithPassword(goal, len);
  const requests = () => withDb((d) => d.prepare("SELECT COUNT(*) AS n FROM v2_requests WHERE ws_id = ?").get(F.ws).n);
  const again = await says(goal, "#send-request", "Not sent yet. Press Send to finish.");
  check("a request comes back as it was written, with the keyboard on Send, and nothing was sent", again && requests() === 0 && (await focus(goal)) === "Send" && (await goal.$eval("#send-request textarea", (e) => e.value)) === "Commit what you have.", [await focus(goal), requests()]);
  await goal.keyboard.press("Enter");
  check("one press then sends it", (await says(goal, status, "Request sent: Checkpoint.")) && requests() === 1, await text(goal, status));
  await shut(goal);
});
/** In a new tab of the page's window: open the sign-in page its line offers, and sign in there. */
async function signInBeside(page, u) {
  const opened = new Promise((r) => page.browserContext().once("targetcreated", (t) => r(t.page())));
  await press(page, "Sign in again in a new tab", "[data-signed-out]");
  const tab = await opened;
  await signInWithPassword(tab, u);
  await until(tab, () => location.pathname.startsWith("/app/w/"));
  await page.bringToFront();
}
run("signed out while a page is open", async () => {
  const { len, mia, team, importer: g, W, A } = F;
  const field = "[data-hold-form] input";
  const page = await openLive(await fresh(len), `${W}/goals/${g.id}`);
  await press(page, `Hold: ${g.title}`);
  await page.waitForSelector(field);
  await page.type(field, "Half a sent");
  const at = page.url();
  const typed = () => page.$eval(field, (e) => e.value).catch(() => "no form");
  endSignIn(len);
  // What somebody else does makes every open page read again.
  must(await as(await fresh(mia), "POST", `${A}/goals`, { title: "Read again", team_id: team }), "goal");
  const told = await says(page, "[data-signed-out]", "You are signed out. This page stays as it is, with what you typed.");
  check("a page that reads by itself stays when the sign-in has ended, says so, and keeps what was typed", told && page.url() === at && (await typed()) === "Half a sent", [told, page.url(), await typed()]);
  if (told) {
    await signInBeside(page, len);
    check("after a new sign-in in another tab the line goes, and the form is as it was", (await until(page, () => !document.querySelector("[data-signed-out]"))) && page.url() === at && (await typed()) === "Half a sent", [page.url(), await typed()]);
    await page.evaluate(() => (window.asItWas = true));
    endSignIn(len);
    must(await as(await fresh(mia), "POST", `${A}/goals`, { title: "And again", team_id: team }), "goal");
    await says(page, "[data-signed-out]", "You are signed out.");
    await signInBeside(page, mia);
    check("when someone else signs in there, the page is read anew for them", await until(page, () => !window.asItWas && !document.querySelector("[data-signed-out]") && document.querySelector("aside")?.innerText.includes("Mia Member")), await text(page, "aside"));
  } else for (const name of ["after a new sign-in in another tab the line goes, and the form is as it was", "when someone else signs in there, the page is read anew for them"]) check(name, false, "the page had gone");
  await shut(page);

  const form = '[data-budget-form] [name="amount"]';
  must(await as(await fresh(len), "PUT", `${A}/teams/${team}/budget`, { amount_usd: 10 }), "budget");
  const lead = await open(await fresh(len), `${W}/spend`);
  await press(lead, "Change budget", "#team-budget");
  await lead.waitForSelector(form);
  await lead.type(form, "7");
  const wanted = await lead.$eval(form, (e) => e.value);
  endSignIn(len);
  await press(lead, "Save budget");
  await sleep(2000);
  check("a form sent after the sign-in ended stays too", new URL(lead.url()).pathname === `${W}/spend` && (await lead.$eval(form, (e) => e.value).catch(() => "no form")) === wanted && (await says(lead, "[data-signed-out]", "You are signed out.")), [lead.url(), wanted]);
  await shut(lead);

  const one = await open(await fresh(len), `${W}/goals/${g.id}`);
  const two = await tabIn(one.browserContext());
  await go(two, `${W}/goals`);
  await one.bringToFront();
  await askToHold(one, len, g, "Two tabs");
  await Promise.all([one.waitForNavigation({ waitUntil: "networkidle2" }), press(one, "Sign in again")]);
  await sleep(500);
  const stays = new URL(two.url()).pathname === `${W}/goals`;
  await signInWithPassword(one, len);
  await says(one, status, "On hold, as you asked before you signed in again");
  await two.bringToFront();
  check("\"Sign in again\" in one tab leaves the other tabs where they are", stays && (await says(two, "main", "Goals")) && new URL(two.url()).pathname === `${W}/goals`, two.url());
  await release(g);
  await press(two, "Sign out");
  check("Sign out on purpose takes this browser's other tabs to the sign-in page", (await until(one, () => location.pathname === "/app/sign-in")) && (await until(two, () => location.pathname === "/app/sign-in")), [one.url(), two.url()]);
  await shut(one);
});
run("release", async () => {
  const { len, payments: g, W } = F;
  const u = await fresh(len);
  must(await as(u, "PUT", `${F.A}/goals/${g.id}/hold`, { reason: "Bank outage." }), "hold");
  const page = await open(u, `${W}/goals/${g.id}`);
  const banner = await text(page, "[data-hold-banner]");
  check("the banner says who, why and what Align does, with one full stop after the reason", banner.includes("On hold.") && banner.includes("You put its agents on hold") && /Reason: Bank outage\.$/m.test(banner) && !banner.includes(".."), banner);
  ageSignIns(len, 20);
  await press(page, `Release: ${g.title}`);
  await says(page, "[data-hold-banner]", "Not released yet.");
  await press(page, "Cancel", "[data-hold-banner]");
  check("Cancel leaves it on hold, with the keyboard on Release", (await until(page, (t) => document.activeElement?.getAttribute("aria-label") === t, `Release: ${g.title}`)) && (await holdOf(g)).held !== null, await focus(page));
  await press(page, `Release: ${g.title}`);
  await says(page, "[data-hold-banner]", "Not released yet.");
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }), press(page, "Sign in again")]);
  await signInWithPassword(page, len);
  const back = await says(page, "[data-hold-back]", "Not released yet. Press Release to finish.");
  check("a release after a new sign-in comes back to the button and is never pressed for the person", back && (await holdOf(g)).held !== null && (await focus(page)).startsWith("Release: "), await focus(page));
  await press(page, `Release: ${g.title}`);
  check("the press then releases, and the page says so and reads it out", (await says(page, status, `Released: “${g.title}”.`)) && (await holdOf(g)).held === null && (await page.$eval(status, (e) => e.getAttribute("role"))) === "status", await text(page, status));
  check("the keyboard keeps a place after the button is gone", await until(page, () => !document.querySelector("[data-hold-banner]") && document.activeElement !== document.body), await focus(page));
  await shut(page);
});

// ======== how far a hold got, from the receipts ========
run("how far a hold got", async () => {
  const { ona, len, importer: g, s, W } = F;
  await spend(s.claude);
  await spend(s.codex);
  const page = await openLive(await fresh(len), `${W}/goals/${g.id}`);
  await press(page, `Hold: ${g.title}`);
  check("before the press the form says how many agents it reaches", (await text(page, "[data-hold-form]")).includes("2 agents are on this goal."), await text(page, "[data-hold-form]"));
  await listen(page);
  await press(page, "Hold", "[data-hold-form]");
  const lineIs = (working, onHold) => until(page, (goal, w, h) => [...document.querySelectorAll(`[data-presence="${goal}"]`)].some((e) => e.dataset.presenceWorking === w && (h ? e.innerText.includes(`${h} on hold`) : !/on hold|paused/.test(e.innerText))), g.id, working, onHold);
  const before = await says(page, "[data-hold-agents]", "2 agents get the hold at their next step.");
  check("after it no agent is said to have the hold before its computer confirmed it, not in the live line either", before && (await lineIs("2", "")), [await text(page, "[data-hold-agents]"), await text(page, `[data-presence="${g.id}"]`)]);
  const read = await until(page, () => document.activeElement?.matches("[data-action-status]"));
  const once = await heard(page, "2 agents get the hold at their next step.");
  await page.keyboard.press("Tab");
  check("the keyboard is on the line that says it is on hold, and one Tab further is Release", read && (await until(page, (t) => document.activeElement?.getAttribute("aria-label") === t, `Release: ${g.title}`)), await focus(page));
  await receipt(s.claude, "hold", "received");
  await sleep(1200);
  const received = await text(page, "[data-hold-agents]");
  await receipt(s.claude, "hold", "enforced");
  check("a computer that only received it does not count; one that confirmed it does, on the open page, with no reload", received === "2 agents get the hold at their next step." && (await says(page, "[data-hold-agents]", "1 of 2 agents has the hold: its next tool call is blocked. 1 gets it at its next step.")), [received, await text(page, "[data-hold-agents]")]);
  const change = await heard(page, "1 of 2 agents has the hold");
  check("how far it got is read out once after the press, and again when it changes", once === 1 && change === 1, [once, change, await page.evaluate(() => window.heard)]);
  check("the live line on the goal counts the same: one works on, one is on hold", await lineIs("1", "1"), await text(page, `[data-presence="${g.id}"]`));
  const agents = await open(await fresh(ona), `${W}/sessions`);
  const rows = await agents.$$eval("[data-session-row]", (e) => Object.fromEntries(e.map((x) => [x.getAttribute("data-session-row"), x.innerText])));
  check("on the Agents page only the confirmed one is \"On hold\"", /On hold\n/.test(rows[s.claude.key]) && rows[s.codex.key].includes("Not on hold yet"), [rows[s.claude.key], rows[s.codex.key]]);
  const only = async (state) => {
    await go(agents, `${W}/sessions?state=${state}`);
    return agents.$$eval("[data-session-row]", (e) => Object.fromEntries(e.map((x) => [x.getAttribute("data-session-row"), x.innerText])));
  };
  const onHold = await only("on_hold");
  const active = await only("active");
  check("the State filter finds what the rows say: On hold only the confirmed one, Active the one that is not on hold yet", Object.keys(onHold).join() === s.claude.key && !active[s.claude.key] && /Active\s+Not on hold yet/.test(active[s.codex.key] ?? ""), [onHold, active]);
  await shut(agents);
  await shut(page);
  await release(g);
  const again = must(await call("PUT", `${F.A}/goals/${g.id}/hold`, { cookie: (await fresh(len)).cookie, body: {} }), "hold again").agents;
  check("a goal held again starts from none: the last hold's receipts don't count", again.total === 2 && again.has === 0 && again.next === 2, again);
  await release(g);
});

// ======== the Agents page ========
run("which agent is which", async () => {
  const { ona, len, mia, vic, s, W } = F;
  await spend(s.claude);
  // A computer confirms a hold and its release for every session it ever shared, the finished ones too: no news from
  // their agents.
  must(await call("PUT", `${F.A}/goals/${F.payments.id}/hold`, { cookie: (await fresh(len)).cookie, body: {} }), "hold");
  for (const state of ["received", "enforced"]) await receipt(s.old, "hold", state);
  await release(F.payments);
  for (const state of ["received", "applied"]) await receipt(s.old, "release", state);
  const page = await open(await fresh(ona), `${W}/sessions`);
  const rows = await page.$$eval("[data-session-row]", (e) => e.map((x) => ({ key: x.getAttribute("data-session-row"), state: x.getAttribute("data-agent-state"), text: x.innerText })));
  const row = Object.fromEntries(rows.map((r) => [r.key, r]));
  const claude = row[s.claude.key];
  check("a row says the person, app, folder, goal, version, last heard and state", ["Mia Member", "Claude Code in importer", "Goal: Ship the importer", "version", "Last heard", "Active"].every((w) => claude.text.includes(w)), claude.text);
  check("the agent heard from last is first", rows[0].key === s.claude.key && rows.findIndex((r) => r.key === s.codex.key) < rows.findIndex((r) => r.key === s.late.key), rows.map((r) => r.text.slice(0, 60)));
  check("a goal the reader can't see is \"a goal you can't see\", never its title", row[s.hidden.key].text.includes("a goal you can't see") && !(await text(page)).includes("quiet plan"), row[s.hidden.key].text);
  check("\"Align can stop this agent\" only for one heard from in the last 15 minutes", claude.text.includes("Align can stop this agent") && !row[s.late.key].text.includes("Align can stop this agent"), row[s.late.key].text);
  check("agents not heard from in a day are folded under their number, also when their computer just confirmed a hold", !row[s.old.key] && (await text(page, "[data-older-agents]")).includes("Show 1 agent not heard from in a day"), await text(page, "[data-older-agents]"));
  await press(page, "Show 1 agent", "[data-older-agents]");
  check("and open with a press, which the address keeps", (await until(page, (k) => !!document.querySelector(`[data-session-row="${k}"]`), s.old.key)) && page.url().includes("older=1"), page.url());
  await go(page, `${W}/sessions`);
  await page.type('input[type="search"]', "gemini");
  await until(page, () => document.querySelectorAll("[data-session-row]").length === 1);
  const found = await page.$$eval("[data-session-row]", (e) => e.map((x) => x.getAttribute("data-session-row")));
  check("the search finds by app and is kept in the address", found.length === 1 && found[0] === s.late.key && new URL(page.url()).searchParams.get("q") === "gemini", [found, page.url()]);
  await go(page, `${W}/sessions?person=${mia.id}&goal=${F.importer.id}&state=active`);
  check("person, goal and state filters come from the address", JSON.stringify(await page.$$eval("[data-session-row]", (e) => e.map((x) => x.getAttribute("data-session-row")))) === JSON.stringify([s.claude.key]), await text(page, "[data-agents-count]"));
  for (const state of ["active", "quiet"]) {
    await go(page, `${W}/sessions?state=${state}`);
    const got = await page.$$eval("[data-session-row]", (e) => e.map((x) => x.getAttribute("data-agent-state")));
    check(`the State filter alone shows only the ${state} ones`, got.length > 0 && got.every((x) => x === state), got);
  }
  const line = await text(page, "[data-agents-count]");
  check("with a filter on, the line above the list says how many match, not that these are all of the last day", /^\d+ agents? match(es)? of \d+, /.test(line) && !line.includes("in the last day"), line);
  await shut(page);
  const own = await open(await fresh(vic), `${W}/sessions`);
  check("a person who is not an owner sees no one else's agents", (await own.$$("[data-session-row]")).length === 0 && (await text(own)).includes("You have not shared an agent with this workspace"), (await text(own)).slice(0, 200));
  check("a viewer is not told how to share one, which they can't", (await text(own)).includes("Viewers can look at a workspace, but they can't share agents with it.") && !(await text(own)).includes("align install"), (await text(own)).slice(0, 400));
  await shut(own);
});

run("who may see what", async () => {
  const { ona, len, mia, vic, importer: g, s, W, A } = F;
  must(await as(await fresh(len), "PUT", `${A}/goals/${g.id}/hold`, { reason: "Look first." }), "hold");
  const read = async (u, p) => must(await as(await fresh(u), "GET", A + p), p);
  const list = async (u) => {
    const d = await read(u, "/agents?limit=50&older=50");
    return { ...d, rows: [...d.agents, ...d.older], text: JSON.stringify(d) };
  };
  const all = await list(ona);
  const hidden = all.rows.find((a) => a.session_key === s.hidden.key);
  check("an owner reads everyone's agents, and of a goal they can't see only that there is one", all.rows.length >= 6 && hidden.goal.private === true && !hidden.goal.title && !hidden.goal.id && !all.text.includes(F.quiet.id) && !all.text.includes("quiet plan"), hidden);
  check("what a person shares from an agent is in no one else's list", all.rows.every((a) => a.own === null && a.mine === false), all.rows.filter((a) => a.own));
  const hers = await list(mia);
  check("a member reads their own agents only", hers.rows.length >= 4 && hers.rows.every((a) => a.owner.id === mia.id && a.own) && !hers.text.includes("Len"), hers.choices);
  const his = await list(vic);
  const [h, holds] = [await read(vic, `/goals/${g.id}/hold`), await read(vic, "/holds")];
  check("a viewer reads no agent, and of a hold who and why, never how many agents it is about", his.all_total === 0 && his.rows.length === 0 && h.held.reason === "Look first." && h.agents === null && holds.holds.length === 1 && holds.holds[0].agents === null && holds.goals.length === 0, [his, h, holds]);
  const page = await open(await fresh(vic), `${W}/goals/${g.id}`);
  const banner = await text(page, "[data-hold-banner]");
  check("the banner says to a viewer what the hold does, not that every agent already has it, and offers no Release", banner.includes("Len Lead put its agents on hold") && banner.includes("Once an agent's computer has the hold, its tools are blocked until someone who can approve for the goal presses Release.") && !(await page.$("[data-hold-banner] button")), banner);
  await shut(page);
  await release(g);
});

run("many agents", async () => {
  const u = await fresh(F.ona);
  const ws = must(await as(u, "POST", "/api/v2/workspaces", { name: "Many agents" }), "workspace").id;
  const one = await share(await pair(u, ws, "Ona's laptop"), ws, "one");
  withDb((d) => {
    const row = d.prepare("SELECT * FROM v2_sessions WHERE session_key = ?").get(one.key);
    const columns = Object.keys(row);
    const add = d.prepare(`INSERT INTO v2_sessions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    for (let i = 1; i < 60; i++) add.run(...Object.values({ ...row, session_key: String(i).padStart(one.key.length, "k") }));
  });
  const page = await open(u, `/app/w/${ws}/sessions`);
  const rows = () => page.$$eval("[data-session-row]", (e) => e.length);
  const first = await rows();
  await press(page, "Show more");
  await until(page, () => document.querySelectorAll("[data-session-row]").length === 60);
  check("a long list shows 50, and Show more adds the rest with the keyboard on the first one added", first === 50 && (await rows()) === 60 && (await until(page, () => document.activeElement === document.querySelectorAll("[data-session-row]")[50])), [first, await rows(), await focus(page)]);
  await page.type('input[type="search"]', "nothing like it");
  await until(page, () => !document.querySelector("[data-session-row]"));
  await press(page, "Clear search and filters");
  check("Clear search brings the list back, with the keyboard in the search field", (await until(page, () => document.querySelectorAll("[data-session-row]").length > 1 && document.activeElement?.type === "search")) && !new URL(page.url()).searchParams.has("q"), [await focus(page), page.url()]);
  await shut(page);
});

run("stop, with who and why", async () => {
  const { ona, mia, s, W } = F;
  await spend(s.claude);
  const heardAt = () => withDb((d) => d.prepare("SELECT updated_at FROM v2_sessions WHERE session_key = ?").get(s.claude.key).updated_at);
  const before = heardAt();
  const owner = await openLive(await fresh(ona), `${W}/sessions`);
  await press(owner, "Stop agent: Mia Member's Claude Code in importer");
  check("stopping someone else's agent asks for a reason first, with the keyboard in the field", (await owner.evaluate(() => document.activeElement?.tagName)) === "INPUT" && (await owner.$("[data-stop-form]")) !== null);
  await owner.type("[data-stop-form] input", "Wrong database. Wait for me");
  await press(owner, "Stop agent", "[data-stop-form]");
  check("the page says it was sent, never that the agent has stopped", (await says(owner, status, "Stop sent to Mia Member's Claude Code in importer. Align blocks its tools at its next step.")) && (await says(owner, `[data-session-row="${s.claude.key}"]`, "Stop sent, not yet received")), await text(owner, status));
  check("a stop pressed here is not news from the agent", heardAt() === before, [before, heardAt()]);
  const page = await open(await fresh(mia), `${W}/sessions`);
  check("the agent's own person sees who stopped it and why", /^Ona Owner pressed Stop, .+ Reason: Wrong database\. Wait for me$/m.test(await text(page, "[data-stopped-by]")), await text(page, "[data-stopped-by]"));
  await press(page, "Resume agent: your Claude Code in importer");
  await page.waitForSelector("[data-confirm]");
  const stopped = () => withDb((d) => d.prepare("SELECT agent_stopped FROM v2_sessions WHERE session_key = ?").get(s.claude.key).agent_stopped);
  check("undoing someone else's stop is asked about first, with their reason", (await text(page, "[data-confirm]")).includes("Ona Owner stopped this agent") && (await text(page, "[data-confirm]")).includes("The reason: “Wrong database. Wait for me”. Resume it anyway? The workspace's History will say that you did.") && stopped() === 1, await text(page, "[data-confirm]"));
  await page.keyboard.press("Escape");
  await sleep(200);
  check("Escape leaves it stopped, and the keyboard is back on the button", stopped() === 1 && (await focus(page)).startsWith("Resume agent"), await focus(page));
  await press(page, "Resume agent: your Claude Code in importer");
  await page.waitForSelector("[data-confirm]");
  await press(page, "Resume agent", "[data-confirm]");
  await says(page, status, "Resume sent to your Claude Code in importer.");
  const lifted = withDb((d) => d.prepare("SELECT actor_id, object_id FROM v2_audit WHERE ws_id = ? AND action = 'session.stop_lifted'").all(F.ws));
  check("the record says who resumed it and whose stop it was", stopped() === 0 && lifted.length === 1 && lifted[0].actor_id === mia.id && lifted[0].object_id === ona.id, lifted);
  const history = await open(await fresh(ona), `${W}/record`);
  const undone = await says(history, "main", "undid your stop of their own Claude Code in importer");
  check("History says that she did, with no person's id in it", undone && !(await text(history)).includes(ona.id), (await text(history)).slice(0, 600));
  await shut(history);
  check("the owner's open page follows without a reload", await says(owner, `[data-session-row="${s.claude.key}"]`, "Resume sent, not yet received"), await text(owner, `[data-session-row="${s.claude.key}"]`));
  const told = must(await as(await fresh(ona), "GET", `${F.A}/since?at=${encodeURIComponent(iso(MIN))}`), "since").events.filter((e) => e.actor?.id === mia.id).map((e) => e.say.map((p) => (typeof p === "string" ? p : p.text)).join(""));
  check("their Home tells the owner once that their stop was undone, and of which agent", told.filter((t) => t.includes("Claude Code")).join() === "undid your stop of their own Claude Code in importer", told);
  await shut(page);
  await shut(owner);
});

run("no browser dialogs", async () => {
  const { mia, miaPc, ws, importer, W } = F;
  const extra = await share(miaPc, ws, `extra-${Date.now()}`, { goal: importer.id, folder: "throwaway", heard: MIN });
  const dialogs = [];
  const page = await open(await fresh(mia), `${W}/sessions?q=throwaway`, { dialogs });
  await page.waitForSelector(`[data-session-row="${extra.key}"]`);
  await press(page, "Details and what you share", `[data-session-row="${extra.key}"]`);
  await press(page, "Delete shared history", `[data-session-row="${extra.key}"]`);
  await page.waitForSelector("[data-confirm]");
  check("deleting history asks in the page, with the keyboard on Cancel", dialogs.length === 0 && (await focus(page)) === "Cancel" && (await text(page, "[data-confirm]")).includes("This can't be undone."), [dialogs, await focus(page)]);
  await press(page, "Delete shared history", "[data-confirm]");
  check("and the row goes, with the keyboard kept", (await until(page, (k) => !document.querySelector(`[data-session-row="${k}"]`), extra.key)) && dialogs.length === 0 && (await until(page, () => document.activeElement !== document.body)), [dialogs, await focus(page)]);
  await shut(page);
});

// ======== the line that says what an action did ========
run("the line is out of the way", async () => {
  const u = await fresh(F.ona);
  const box = 'input[name="restrict-tier-3"]';
  const saved = async (page) => {
    // The rules are folded: closed, they say what is in force.
    await page.$eval("[data-sharing-rules]", (e) => (e.open = true));
    await page.click(box);
    return says(page, status, "Saved: ");
  };
  const phone = await open(u, `${F.W}/people`, { width: 390, height: 844 });
  const told = await saved(phone);
  // The button at the bottom edge of the window: is it what a finger there would press?
  const hit = await phone.$eval('form:has(input[type="url"]) button[type="submit"]', (e) => {
    scrollBy(0, e.getBoundingClientRect().bottom - innerHeight);
    const r = e.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { free: e.contains(top), bottom: Math.round(r.bottom), top: top?.outerHTML.slice(0, 120) };
  });
  check("on a phone it lies over no button at the bottom of the window", told && hit.free, hit);
  await shut(phone);
  const g = F.importer;
  const held = await open(await fresh(F.len), `${F.W}/goals/${g.id}`, { width: 320, height: 480 });
  await press(held, `Hold: ${g.title}`);
  await held.type("[data-hold-form] input", "Wrong table. Wait until the new one is in place and its numbers add up again, then go on from the first step.");
  await press(held, "Hold", "[data-hold-form]");
  await says(held, status, "On hold: ");
  // What a finger on these would touch: the words, and Release itself, neither of them under the line.
  const seen = await until(held, () =>
    ["strong", "[data-hold-agents]", 'button[aria-label^="Release: "]'].every((s) => {
      const e = document.querySelector(`[data-hold-banner] ${s}`);
      const r = e?.getClientRects()[0];
      return !!r && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }),
  );
  check("on a phone a Hold brings what took its place into view, clear of the line: the state, how far it got and Release", seen, await held.evaluate((s) => [scrollY, document.querySelector("[data-hold-banner]")?.getBoundingClientRect().top, document.querySelector(s).parentElement.getBoundingClientRect().bottom], status));
  await shut(held);
  await release(g);
  const page = await open(u, `${F.W}/people`);
  await saved(page);
  const covered = [];
  let moved = 0;
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate((s) => {
      const line = document.querySelector(s);
      const e = document.activeElement;
      if (!line.textContent || !e.closest("main")) return null;
      return { over: Math.round(e.getBoundingClientRect().bottom - line.parentElement.getBoundingClientRect().top), y: scrollY, what: (e.innerText || e.getAttribute("aria-label") || e.tagName).slice(0, 40) };
    }, status);
    if (!at) break;
    moved = Math.max(moved, at.y);
    if (at.over > 0) covered.push(at);
  }
  check("on a wide window every control Tab moves to stays above it, to the end of the page", moved > 0 && covered.length === 0, { moved, covered });
  await shut(page);
});

// ======== the menu ========
run("the menu", async () => {
  const { len, mia, importer: g, W } = F;
  const c = must(await as(mia, "POST", `${F.A}/goals/${g.id}/change-requests`, { base_version: g.version, changes: { title: "Ship the importer twice" }, reason: "Two sources now" }), "a proposal");
  const page = await open(await fresh(len), W);
  await until(page, () => !!document.querySelector("nav [data-menu-count]") && document.querySelector("[data-home-count]")?.getAttribute("data-home-count") !== "reading");
  const menu = await page.evaluate(() => [...document.querySelectorAll("nav a")].filter((a) => a.getClientRects().length > 0).map((a) => a.innerText.replace(/\s+/g, " ").trim()));
  const at = (name) => menu.findIndex((m) => m === name || m.startsWith(`${name} `));
  check("the menu is Home, Agents, Spend, and no Inbox", at("Home") >= 0 && at("Home") < at("Agents") && at("Agents") < at("Spend") && !menu.some((m) => /Inbox|Live Agents|Audit|Sessions/.test(m)), menu);
  const numbers = () => page.evaluate(() => ["data-menu-count", "data-home-count"].map((a) => Number(document.querySelector(`[${a}]`)?.getAttribute(a) ?? 0)));
  const [shown, heading] = await numbers();
  check("its number is the number in Home's heading", shown > 0 && shown === heading, [shown, heading]);
  await goLive(page, `${W}/goals`);
  const elsewhere = (await numbers())[0];
  must(await as(mia, "POST", `${F.A}/goals/${g.id}/change-requests/${c.id}/withdraw`, {}), "withdraw");
  check("another page shows the same number, and follows when the thing is dealt with", elsewhere === shown && (await until(page, (n) => Number(document.querySelector("nav [data-menu-count]")?.getAttribute("data-menu-count") ?? 0) === n - 1, shown)), [elsewhere, await numbers()]);
  for (const [p, h1, title] of [["/sessions", "Agents", "Agents"], ["/spend", "Spend", "Spend"]]) {
    await go(page, W + p);
    check(`${p}: the page, the browser tab and the menu say ${h1}`, (await text(page, "h1")) === h1 && (await page.title()).startsWith(title) && (await page.$$eval('nav [aria-current="page"]', (e) => e.map((x) => x.innerText.trim()))).some((t) => t.startsWith(h1)), [await text(page, "h1"), await page.title()]);
  }
  await go(page, `/app/inbox?workspace_id=${F.ws}`);
  check("teammate requests are a tab under Agents, and the old address keeps working", (await page.title()).startsWith("Teammate requests") && (await page.$$eval('nav [aria-current="page"]', (e) => e.map((x) => x.innerText.trim()))).join() === "Agents,Teammate requests" && (await page.evaluate(() => [...document.querySelectorAll("nav a")].some((a) => a.innerText.includes("Spend") && a.href.includes("/w/")))), [await page.title(), await page.$$eval('nav [aria-current="page"]', (e) => e.map((x) => x.innerText.trim()))]);
  await go(page, W);
  await page.keyboard.press("Tab");
  const first = await focus(page);
  await page.keyboard.press("Enter");
  await sleep(200);
  check("the first Tab offers to skip the menu, and Enter goes to the page", /^Skip to/.test(first) && (await page.evaluate(() => !!document.activeElement?.closest("main") || document.activeElement?.tagName === "MAIN")), [first, await focus(page)]);
  await shut(page);
});

run("a teammate's request", async () => {
  const { len, mia, miaPc, W } = F;
  const u = await fresh(len);
  const page = await open(u, null);
  const numbers = async () => {
    await go(page, W);
    await until(page, () => /^\d+$/.test(document.querySelector("[data-home-count]")?.getAttribute("data-home-count") ?? "") && !document.querySelector("[data-needs-loading]"));
    return page.evaluate(() => ["data-menu-count", "data-home-count"].map((a) => Number(document.querySelector(`[${a}]`)?.getAttribute(a) ?? 0)));
  };
  const before = await numbers();
  // The row Align keeps when an agent on her computer sends one (POST /api/v2/relay/handoffs).
  withDb((d) => d.prepare("INSERT INTO v3_handoffs (id, ws_id, sender_id, recipient_id, sender_device_id, correlation_id, action, summary, payload_digest, payload_bytes, state, sender_authority, seq, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'one', 'review', 'Look at the retry code', ?, 20, 'pending_consent', 'once', 1, ?, ?)").run(`ho_${randomUUID()}`, F.ws, mia.id, len.id, miaPc.id, "0".repeat(64), Date.now() - 5 * MIN, Date.now() + DAY));
  const after = await numbers();
  const main = await text(page);
  check("Home lists it and both numbers count it", main.includes("Mia Member asks you for a code review") && main.includes("“Look at the retry code”") && after.every((n, i) => n === before[i] + 1) && after[0] === after[1], [before, after, main.slice(0, 700)]);
  const link = await page.evaluateHandle(() => [...document.querySelectorAll("main a[href]")].find((a) => a.getAttribute("href").startsWith("/app/inbox")) ?? null);
  if (link.asElement()) await Promise.all([page.waitForNavigation({ waitUntil: "networkidle2" }).catch(() => undefined), link.asElement().click()]);
  const waits = await until(page, () => location.pathname === "/app/inbox" && [...document.querySelectorAll("main")].some((m) => m.getClientRects().length > 0 && m.innerText.includes("Look at the retry code")));
  check("its row opens Teammate requests, where it waits for the answer", waits && (await current(page)).some((t) => t.startsWith("Teammate requests 1")), [page.url(), await current(page)]);
  const others = JSON.stringify([must(await as(await fresh(mia), "GET", `${F.A}/home`), "home"), must(await as(await fresh(F.ona), "GET", `${F.A}/home`), "home")]);
  check("nobody else's Home has it", !others.includes("Look at the retry code"));
  await shut(page);
  withDb((d) => d.prepare("DELETE FROM v3_handoffs WHERE recipient_id = ?").run(len.id));
});

// ======== open pages follow a change ========
run("open pages stay current", async () => {
  const { ona, len, importer: g, W } = F;
  const u = await fresh(ona);
  const [goals, work, dependencies, record] = await Promise.all(["goals", "work", "dependencies", "record"].map((p) => openLive(u, `${W}/${p}`)));
  const title = `A goal made meanwhile ${Date.now() % 1000}`;
  must(await as(len, "POST", `${F.A}/goals`, { title, team_id: F.team }), "goal");
  check("Goals shows a goal somebody else made", await says(goals, "main", title));
  check("Work shows it", await says(work, "main", title));
  check("Dependencies shows it", await says(dependencies, "main", title));
  check("History shows that he did", await says(record, "main", title));
  const l = await fresh(len);
  must(await as(l, "PUT", `${F.A}/goals/${g.id}/hold`, { reason: "From another window" }), "hold");
  check("Goals marks one that was just put on hold", await until(goals, (id) => !!document.querySelector(`[data-held-goal="${id}"]`), g.id));
  await release(g);
  check("and unmarks it after the release", await until(goals, (id) => !document.querySelector(`[data-held-goal="${id}"]`), g.id));
  for (const p of [goals, work, dependencies, record]) await shut(p);
});

run("many tabs", async () => {
  const { len, payments: g, W } = F;
  const u = await fresh(len);
  const other = must(await as(u, "POST", "/api/v2/workspaces", { name: "Len's own" }), "workspace").id;
  const first = await openLive(u, `${W}/goals/${g.id}`);
  const ctx = first.browserContext();
  const opened = [];
  let agents;
  for (const p of [`${W}/sessions`, `${W}/spend`, `${W}/goals`, `/app/w/${other}/goals`, `/app/w/${other}/sessions`, `/app/w/${other}/spend`]) {
    const tab = await tabIn(ctx);
    agents ??= tab;
    opened.push(await Promise.race([goLive(tab, p).then(() => true, () => false), sleep(20_000).then(() => false)]));
  }
  check("seven tabs of one window all open and go live", opened.every(Boolean), opened);
  const streams = async () => must(await call("GET", "/api/v2/health"), "health").liveStreams;
  for (let i = 0; i < 30 && (await streams()) !== 1; i++) await sleep(200);
  check("only the tab on screen keeps a live stream: a browser has six connections to one address", (await streams()) === 1, await streams());
  await first.bringToFront();
  await press(first, `Hold: ${g.title}`);
  await press(first, "Hold", "[data-hold-form]");
  check("a Hold in the first of them goes through", await says(first, status, `On hold: “${g.title}”.`), [await text(first, status), await text(first, "[data-hold-form]")]);
  await agents.bringToFront();
  check("a tab that was hidden shows it when the person comes back, with no reload", await says(agents, `[data-hold-banner="${g.id}"]`, "You put its agents on hold"), (await text(agents)).slice(0, 300));
  // Hidden before its stream opened: it can't ask what moved since an event it never had.
  const late = await tabIn(ctx);
  await late.goto(`${BASE}${W}/goals`, { waitUntil: "domcontentloaded" });
  const marked = await until(late, (id) => !!document.querySelector(`[data-held-goal="${id}"]`), g.id);
  await agents.bringToFront();
  await release(g);
  await late.bringToFront();
  check("so does one that was hidden before it went live", marked && (await until(late, (id) => !document.querySelector(`[data-held-goal="${id}"]`), g.id)), marked);
  await shut(first);
});

run("a page that is not live", async () => {
  const { ona, W, A } = F;
  const u = await fresh(ona);
  const words = "Updates when you act or reload";
  // Four live views of one workspace are the most a person gets. The answers are kept: Node closes one nobody holds on to.
  const four = [];
  for (let i = 0; i < 4; i++) {
    const c = new AbortController();
    four.push({ c, answer: await fetch(`${BASE}${A}/stream`, { headers: { cookie: u.cookie }, signal: c.signal }) });
  }
  const home = await open(u, W);
  check("Home says once that it does not update by itself", (await says(home, "main", words)) && (await text(home)).split(words).length === 2, (await text(home)).slice(0, 300));
  await shut(home);
  const page = await open(u, `${W}/spend`);
  check("so does another page, at its top", (await says(page, "main > p", words)), (await text(page)).slice(0, 200));
  must({ status: Math.max(...four.map((x) => x.answer.status)) }, "four streams");
  for (const x of four) x.c.abort();
  check("and the words go once there is room for its stream", await until(page, (w) => !document.querySelector("main").innerText.includes(w), words), (await text(page)).slice(0, 200));
  await shut(page);
});

// Every browser test that waits for a page to come to rest needs this: the live stream is a request that never ends.
run("a slow computer", async () => {
  const page = await open(await fresh(F.ona), null);
  // The page draws for a second right after its last read.
  await page.evaluateOnNewDocument(() => {
    const real = window.fetch;
    let draw;
    window.fetch = (...a) =>
      real(...a).finally(() => {
        clearTimeout(draw);
        draw = setTimeout(() => {
          const from = performance.now();
          while (performance.now() - from < 1100);
        }, 50);
      });
  });
  const rest = await page.goto(`${BASE}${F.W}/alignments`, { waitUntil: "networkidle0", timeout: 15_000 }).then(
    () => true,
    (e) => e.message,
  );
  check("a page comes to rest, with no request open, before its live stream starts", rest === true, rest);
  await shut(page);
});

// ======== Spend ========
const spendNumbers = (page) =>
  page.evaluate(() => {
    const broken = [];
    let numbers = 0;
    const walk = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      const lines = (from, to) => {
        const r = document.createRange();
        r.setStart(t, from);
        r.setEnd(t, to);
        return new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size;
      };
      if (t.parentElement.closest("th")) for (const w of t.data.matchAll(/\S+/g)) if (lines(w.index, w.index + w[0].length) > 1) broken.push(w[0]);
      const v = t.data.trim();
      if (v.length < 3 || !/^-?\$?[\d,.]+%?$/.test(v) || !lines(0, t.length)) continue;
      numbers++;
      if (lines(0, t.length) > 1) broken.push(v);
    }
    return { numbers, broken, sideways: document.documentElement.scrollWidth - innerWidth };
  });

run("Spend's first screen", async () => {
  const { ona, len, team, W, A, s } = F;
  await spend(s.claude, { micros: 7_000_000, tokens: 285_980 });
  withDb((d) => d.prepare("INSERT INTO v2_usage SELECT ws_id, session_key, 'long-ago', epoch_id, ?, model, query_source, input, output, cache_read, cache_write_5m, cache_write_1h, cache_write_unsplit, basis, 900000000, price_table_version, source, received_at FROM v2_usage WHERE session_key = ? LIMIT 1").run(iso(50 * DAY), s.old.key));
  const lead = await fresh(len);
  must(await as(lead, "PUT", `${A}/teams/${team}/budget`, { amount_usd: 10 }), "budget");
  const asked = [];
  const page = await open(await fresh(ona), null);
  page.on("request", (r) => asked.push(r.url().replace(BASE + A, "")));
  await go(page, `${W}/spend`);
  await page.waitForSelector("[data-burn]");
  const places = await page.evaluate(() => {
    const y = (e) => (e ? e.getBoundingClientRect().bottom + scrollY : Infinity);
    return { facts: y(document.querySelector("[data-spend-facts]")), targets: y([...document.querySelectorAll('ul[aria-label="Allocation by goal"] li')].at(1)), forms: document.querySelectorAll("main form").length };
  });
  check("the total, the budget and the shares against targets are in the first screen, and no form is open", places.facts < 420 && places.targets < 900 && places.forms === 0, places);
  const facts = await text(page, "[data-spend-facts]");
  check("it opens on the last 30 days", facts.includes("Last 30 days") && !facts.includes("$9"), facts);
  check("a budget that is passed says by how much, and a negative amount reads -$15.00, never $-15.00", /Budget of Core this month/.test(facts) && / over\./.test(facts) && /-\$\d/.test(await text(page, "[data-burn]")) && !(await text(page)).includes("$-"), [facts, await text(page, "[data-burn]")]);
  const count = (re) => asked.filter((u) => re.test(u)).length;
  check("each of the page's reads is asked for once, and what a closed form needs is not read", count(/^\/spend\/home-team$/) === 1 && count(/^\/allocation/) === 1 && count(/\/budget\?/) === 1 && count(/^\/goals$/) === 0 && count(/^\/spend\?/) === 1, asked.filter((u) => u.startsWith("/")));
  await press(page, "All time");
  check("all time is one press away, and the address keeps it", (await says(page, "[data-spend-facts]", "All time.")) && (await until(page, () => /\$9\d\d\./.test(document.querySelector("[data-spend-facts]").innerText))) && new URL(page.url()).searchParams.get("period") === "all", await text(page, "[data-spend-facts]"));
  await page.select('select[aria-label="Group by"]', "team");
  await until(page, () => /^Cost by team/m.test(document.querySelector("main").innerText));
  await page.reload({ waitUntil: "networkidle2" });
  check("the period and the grouping survive a reload", (await page.$eval('select[aria-label="Group by"]', (e) => e.value)) === "team" && (await text(page, "[data-spend-facts]")).includes("All time."), page.url());
  await shut(page);
  for (const [width, height] of [[1100, 800], [1024, 768], [820, 1180], [390, 844], [320, 700]]) {
    const p = await open(await fresh(ona), `${W}/spend`, { width, height });
    const n = await spendNumbers(p);
    check(`${width} px: no number and no word of a heading is broken over two lines, and the page does not scroll sideways`, n.numbers >= 10 && n.broken.length === 0 && n.sideways <= 0, n);
    await shut(p);
  }
});

run("budgets", async () => {
  const { ona, len, mia, team, W, A } = F;
  const lead = await open(await fresh(len), `${W}/spend`);
  await press(lead, "Change budget", "#team-budget");
  await lead.waitForSelector("[data-budget-form]");
  check("a form opens with the keyboard in its first field", (await lead.evaluate(() => document.activeElement?.getAttribute("name"))) === "amount");
  await lead.$eval('[data-budget-form] [name="amount"]', (e) => e.select());
  await lead.keyboard.press("Backspace");
  await press(lead, "Save budget");
  check("a wrong field says what is missing and takes the keyboard", (await says(lead, "[data-budget-form] [role=alert]", "Enter the budget amount")) && (await lead.evaluate(() => document.activeElement?.getAttribute("name"))) === "amount");
  await lead.type('[data-budget-form] [name="amount"]', "11");
  await press(lead, "Save budget");
  const saved = await says(lead, "#team-budget [role=status]", "Budget saved.");
  check("saving closes the form, says so and keeps the keyboard", saved && (await until(lead, () => !document.querySelector("[data-budget-form]"))) && (await focus(lead)) !== "BODY", await focus(lead));
  await lead.reload({ waitUntil: "networkidle2" });
  check("\"Budget saved.\" is still there after a reload", await says(lead, "#team-budget [role=status]", "Budget saved."));
  const member = await open(await fresh(mia), `${W}/spend`);
  await press(member, "Ask for more", "#team-budget");
  await member.waitForSelector("[data-budget-request-form]");
  await member.type('[data-budget-request-form] [name="amount"]', "20");
  await press(member, "Send budget request");
  check("asking without a reason says what is missing", await says(member, "[data-budget-request-form] [role=alert]", "Explain why this request is needed."));
  await member.type('[data-budget-request-form] [name="reason"]', "Two more reviews");
  await press(member, "Send budget request");
  await says(member, "[data-budget-request-form]", "Recorded.");
  const month = new Date().toISOString().slice(0, 7);
  const r = must(await as(mia, "GET", `${A}/budget-requests?month=${month}`), "requests").mine[0];
  for (const width of [1440, 390]) {
    const p = await open(await fresh(ona), `${W}/spend?team=${team}&month=${month}&request=${r.id}`, { width, height: 900 });
    await p.waitForSelector("[data-budget-approve]");
    await sleep(700);
    const y = await p.evaluate(() => document.querySelector("[data-budget-request]").getBoundingClientRect().top);
    check(`${width} px: a budget request's link opens on that request, with the keyboard there`, y >= 0 && y < 420 && (await focus(p)).startsWith("Mia Member asked for $20.00"), [y, await focus(p)]);
    if (width === 1440) {
      await press(p, "Decline budget request");
      const error = await text(p, "[data-budget-decline] [role=alert]");
      check("declining without a reason says \"Say why you decline.\"", error.trim() === "Say why you decline." && (await p.evaluate(() => document.activeElement?.closest("[data-budget-decline]") !== null)), error);
    }
    await shut(p);
  }
  await shut(member);
  await shut(lead);
});

run("nothing spent yet", async () => {
  const { ona } = F;
  const u = await fresh(ona);
  const ws = must(await as(u, "POST", "/api/v2/workspaces", { name: "Nothing yet" }), "workspace").id;
  const page = await open(u, `/app/w/${ws}/spend`);
  const t = await text(page);
  check("a workspace with no usage says so in words, with no table of zeros", t.includes("No spend in the last 30 days") && t.includes("Cost shows here once") && (await page.$$("main table")).length === 0, t.slice(0, 500));
  await press(page, "See all time");
  check("See all time reads it, and the keyboard keeps its place", (await says(page, "main", "No spend yet")) && (await until(page, () => document.activeElement !== document.body)) && page.url().includes("period=all"), [await focus(page), page.url()]);
  await shut(page);
});

// ======== reads ========
run("reads", async () => {
  const { len, importer: g, W, A } = F;
  const u = await fresh(len);
  const asked = [];
  const page = await open(u, null);
  page.on("request", (r) => asked.push(r.url().replace(BASE + A, "")));
  await go(page, `${W}/goals/${g.id}`);
  await sleep(800);
  check("opening a goal reads the list of goals once", asked.filter((x) => x === "/goals").length === 1, asked.filter((x) => x.startsWith("/")));
  await shut(page);
  for (const [p, api] of [["/sessions", "/agents"], ["/spend", "/spend?"], ["/goals", "/goals"], [`/goals/${g.id}`, `/goals/${g.id}`], ["/people", ""]]) {
    let broken = true;
    const x = await open(u, null);
    await x.setRequestInterception(true);
    x.on("request", (r) => (broken && (api ? r.url().startsWith(`${BASE}${A}${api}`) : r.url() === BASE + A) ? r.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "server_error", message: "Something went wrong." }) }) : r.continue()));
    await go(x, W + p);
    const failed = await says(x, "main button", "Try again");
    broken = false;
    await press(x, "Try again", "main");
    check(`${p.replace(g.id, "<goal>")}: a read that failed offers "Try again", which reads it`, failed && (await until(x, () => !document.querySelector("main").innerText.includes("Something went wrong."))), (await text(x)).slice(0, 300));
    check(`${p.replace(g.id, "<goal>")}: and the keyboard keeps a place`, await until(x, () => document.activeElement !== document.body), await focus(x));
    await shut(x);
  }
  const x = await open(u, null);
  await x.setRequestInterception(true);
  x.on("request", (r) => (r.url().includes("/api/v2/") ? r.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "server_error", message: "Something went wrong." }) }) : r.continue()));
  await go(x, `${W}/spend`);
  check("Spend with every read failed: nothing says it is still loading, and no number is made up", (await until(x, () => !/Loading|…/.test(document.querySelector("main").innerText))) && (await text(x, "[data-spend-facts]")).split("Unknown").length === 4, await text(x));
  await shut(x);
});

try {
  if (!existsSync(CHROME)) throw new Error(`no Chrome at ${CHROME}`);
  if (!process.argv.includes("--no-build")) {
    const b = spawnSync(process.execPath, [NEXT_BIN, "build"], { cwd: ROOT, stdio: "inherit" });
    if (b.status !== 0) throw new Error("the build failed");
  }
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  await start();
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-first-run", "--no-default-browser-check", "--mute-audio", ...(process.env.CI ? ["--no-sandbox"] : [])], userDataDir: path.join(TMP, "chrome") });
  F = await fixture();
  for (const [name, fn] of parts) {
    if (ONLY.length && !ONLY.some((w) => name.includes(w))) continue;
    part = name;
    const t = Date.now();
    try {
      await fn();
    } catch (e) {
      check("ran to its end", false, e?.stack ?? e);
    }
    if (process.env.ALIGN_TEST_TIMES) console.log(`      ${name}: ${Date.now() - t} ms`);
    for (const c of browser.browserContexts().slice(1)) await c.close().catch(() => undefined);
    if (F) for (const g of [F.importer, F.payments]) await release(g).catch(() => undefined);
  }
  part = "all";
  check("no page threw an error", pageErrors.length === 0, pageErrors);
} catch (e) {
  part = "setup";
  check("ran", false, e?.stack ?? e);
} finally {
  await browser?.close().catch(() => undefined);
  stop();
  stub.close();
  await sleep(300);
  rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
}
console.log(`\ntest-agents-pages: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
