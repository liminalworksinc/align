#!/usr/bin/env node
// `npm run quickstart` (scripts/quickstart.mjs) in a temporary folder with a stand-in for Next.js: it builds the web app
// once, again only when its code changed or its build is gone, starts the production server (`--dev` starts the
// development server), and ends it on Ctrl+C.
// Usage: node --test scripts/test-quickstart.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "align-quickstart-"));
const app = path.join(tmp, "app folder");
const log = path.join(tmp, "next.log");
let port;

// Stands in for Next.js: writes down how it was called; `build` clears .next and ends by writing BUILD_ID, which `start`
// needs; `start` and `dev` answer the health check, write the sign-in link and Align's pid file, and at a signal wait for
// every open connection, as next/dist/server/lib/start-server.js does. /live stays open, as a workspace page's updates do.
const NEXT = `
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const [mode, ...args] = process.argv.slice(2);
const log = (line) => appendFileSync(process.env.TEST_LOG, line + "\\n");
log(mode);
if (mode === "build") {
  rmSync(".next", { recursive: true, force: true });
  mkdirSync(".next");
  console.log("a long table of routes");
  if (existsSync("break-the-build")) { console.error("Type error in app/page.tsx"); process.exit(1); }
  writeFileSync(".next/BUILD_ID", "x");
} else if (mode === "start" && !existsSync(".next/BUILD_ID")) {
  console.error("Could not find a production build in the '.next' directory.");
  process.exit(1);
} else {
  const port = Number(args[args.indexOf("-p") + 1]);
  mkdirSync("data/v2", { recursive: true });
  writeFileSync("data/.pid", String(process.pid));
  process.on("exit", () => rmSync("data/.pid"));
  writeFileSync("data/v2/sign-in.txt", "http://127.0.0.1:" + port + "/app/sign-in?email=owner%40align.localhost&code=123456\\n");
  const server = createServer((req, res) => {
    if (req.url === "/live") return void res.writeHead(200, { "content-type": "text/event-stream" }).write(": open\\n\\n");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  }).listen(port, "127.0.0.1");
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]])
    process.on(sig, () => {
      log(sig);
      server.close(() => process.exit(code));
    });
}
`;
// Stands in for npm where a test asks for it: `npm ci` clears node_modules and fills it again.
const NPM = `#!/bin/sh
echo "npm $*" >>"$TEST_LOG"
[ "$1" = ci ] && rm -rf node_modules && cp -R "$TEST_PACKAGES" node_modules
`;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });

/** Runs quickstart until it says Align is running (then stops it, unless `keep`) or ends by itself. */
function quickstart(args = [], { keep = false, env: more = {} } = {}) {
  const env = { ...process.env, PORT: String(port), TEST_LOG: log, ALIGN_NO_BROWSER: "1", npm_config_update_notifier: "false", ...more };
  for (const k of ["ALIGN_DATA_DIR", "ALIGN_LOCAL_OWNER_EMAIL", "NODE_TEST_CONTEXT"]) delete env[k];
  const child = spawn(process.execPath, [path.join(app, "scripts", "quickstart.mjs"), ...args], { env, cwd: tmp });
  let out = "";
  const closed = new Promise((resolve) => child.on("close", (code) => resolve({ out, code })));
  const stop = (sig = "SIGTERM") => {
    child.kill(sig);
    return closed;
  };
  const running = new Promise((resolve) => {
    const read = (chunk) => {
      out += chunk;
      if (/Align is running locally[^]*Press Ctrl\+C/.test(out)) resolve({ out, stop });
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
  });
  return keep ? Promise.race([running, closed.then((r) => ({ ...r, stop }))]) : Promise.race([running.then(() => stop()), closed]);
}

/** What Next.js (and a stand-in npm) was asked to do since the last call, and the signals it got if `signals`. */
const calls = ({ signals = false } = {}) => {
  const lines = readFileSync(log, "utf8").trim().split("\n").filter((l) => l && (signals || !l.startsWith("SIG")));
  writeFileSync(log, "");
  return lines;
};
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

before(async () => {
  port = await freePort();
  mkdirSync(path.join(app, "scripts"), { recursive: true });
  cpSync(path.join(REPO, "scripts", "quickstart.mjs"), path.join(app, "scripts", "quickstart.mjs"));
  mkdirSync(path.join(app, "node_modules", ".bin"), { recursive: true });
  writeFileSync(path.join(app, "node_modules", "next.mjs"), NEXT);
  writeFileSync(path.join(app, "node_modules", ".bin", "next"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(app, "node_modules", "next.mjs")}" "$@"\n`, { mode: 0o755 });
  writeFileSync(path.join(app, "node_modules", ".package-lock.json"), "{}");
  writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "align", scripts: { build: "next build" } }));
  mkdirSync(path.join(app, "app", "nested"), { recursive: true });
  writeFileSync(path.join(app, "app", "nested", "page.tsx"), "export default 1;\n");
  // The align CLI is not built here: starting the web app does not need it.
  mkdirSync(path.join(app, "packages", "align-agent"), { recursive: true });
});
beforeEach(() => writeFileSync(log, ""));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("the first start builds once, says how long it takes, and runs the production server", async () => {
  const { out } = await quickstart();
  assert.deepEqual(calls(), ["build", "start"]);
  assert.match(out, /Building the web app\. This takes about a minute, or a few on a busy computer, once after each install or update\./);
  assert.doesNotMatch(out, /a long table of routes/);
  assert.match(out, new RegExp(`Sign-in URL: {2}http://127\\.0\\.0\\.1:${port}/app/sign-in\\?`));
  assert.ok(out.includes(`\n  align login --server http://127.0.0.1:${port} && align install\n`), out);
  assert.ok(out.includes('\n  align share --dir --workspace "<workspace>" --goal "<goal title>"\n'), "naming the workspace too: it is needed as soon as there are two");
});

test("later starts do not build, also after a file that is not the web app's code changed", async () => {
  writeFileSync(path.join(app, "README.md"), "changed\n");
  writeFileSync(path.join(app, "app", ".DS_Store"), "left by Finder");
  const { out } = await quickstart();
  assert.deepEqual(calls(), ["start"]);
  assert.doesNotMatch(out, /Building/);
});

test("changed code is built again: a file edited or added", async () => {
  const page = path.join(app, "app", "nested", "page.tsx");
  writeFileSync(page, "export default 2;\n");
  await quickstart();
  assert.deepEqual(calls(), ["build", "start"]);
  writeFileSync(path.join(app, "app", "new.tsx"), "");
  await quickstart();
  assert.deepEqual(calls(), ["build", "start"]);
  await quickstart();
  assert.deepEqual(calls(), ["start"]);
});

test("an update that changed none of the web app's code still starts: the installer took the build's marker away", async () => {
  rmSync(path.join(app, ".next", "BUILD_ID"));
  const { out } = await quickstart();
  assert.deepEqual(calls(), ["build", "start"]);
  assert.match(out, /Align is running locally at/);
  await quickstart();
  assert.deepEqual(calls(), ["start"]);
});

test("packages whose installation was cut short are installed again", async () => {
  const packages = path.join(tmp, "packages");
  const bin = path.join(tmp, "bin");
  cpSync(path.join(app, "node_modules"), packages, { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), NPM, { mode: 0o755 });
  // What a stopped `npm ci` leaves: some packages, no commands yet, and not the list npm writes last.
  for (const f of [".bin", ".package-lock.json"]) rmSync(path.join(app, "node_modules", f), { recursive: true });
  const { out } = await quickstart([], { env: { PATH: `${bin}:${process.env.PATH}`, TEST_PACKAGES: packages } });
  assert.deepEqual(calls(), ["npm ci", "start"], out);
  assert.match(out, /Installing the web app's packages/);
});

test("a build that fails shows why, starts nothing, and is made again at the next start", async () => {
  writeFileSync(path.join(app, "app", "new.tsx"), "export default 3;\n");
  writeFileSync(path.join(app, "break-the-build"), "");
  const { out, code } = await quickstart();
  assert.equal(code, 1);
  assert.deepEqual(calls(), ["build"]);
  assert.match(out, /Type error in app\/page\.tsx/);
  assert.match(out, /npm run build failed/);
  rmSync(path.join(app, "break-the-build"));
  await quickstart();
  assert.deepEqual(calls(), ["build", "start"]);
});

test("--dev runs the development server and builds nothing", async () => {
  writeFileSync(path.join(app, "app", "new.tsx"), "export default 4;\n");
  await quickstart(["--dev"]);
  assert.deepEqual(calls(), ["dev"]);
});

test("while Align is running, a second start builds nothing under it, prints the sign-in link, and says when Align was updated since", async () => {
  const running = await quickstart([], { keep: true });
  calls();
  const same = await quickstart();
  writeFileSync(path.join(app, "app", "new.tsx"), "export default 5;\n");
  const updated = await quickstart();
  const dev = await quickstart(["--dev"]);
  await running.stop();
  const again = await quickstart();
  assert.deepEqual([same.code, updated.code, dev.code], [0, 0, 0]);
  assert.deepEqual(calls(), ["build", "start"]);
  for (const { out } of [same, updated, dev]) {
    assert.match(out, /Align is already running at/);
    assert.match(out, /Sign-in URL:/);
  }
  const notice = /^Align was updated after this one was started\. To use the new version, press Ctrl\+C where it runs, then start it again\.$/m;
  assert.match(updated.out, notice);
  for (const { out } of [same, dev, again]) assert.doesNotMatch(out, /was updated/);
});

test("Ctrl+C ends Align, also while a page is open, and leaves nothing that stops the next start", { timeout: 60_000 }, async (t) => {
  const pidFile = path.join(app, "data", ".pid");
  const press = async ({ page }) => {
    const running = await quickstart([], { keep: true });
    calls();
    const server = Number(readFileSync(pidFile, "utf8"));
    t.after(() => alive(server) && process.kill(server, "SIGKILL"));
    const open = page ? await fetch(`http://127.0.0.1:${port}/live`) : null;
    const t0 = Date.now();
    // From the terminal, and once more from npm, which passes it on.
    running.stop("SIGINT");
    const { code } = await running.stop("SIGINT");
    const ms = Date.now() - t0;
    await open?.body.cancel().catch(() => {});
    assert.equal(code, 0, "npm would print an error for any other");
    assert.equal(alive(server), false);
    assert.equal(existsSync(pidFile), false);
    assert.deepEqual(calls({ signals: true }), ["SIGINT"], "the server is asked once");
    return ms;
  };
  assert.ok((await press({ page: false })) < 2_000);
  const ms = await press({ page: true });
  assert.ok(ms >= 2_000 && ms < 10_000, `${ms} ms`);
  await quickstart();
  assert.deepEqual(calls(), ["start"]);
});

// The build is made again only when one of these files changed, so nothing the web app imports may lie outside them.
test("everything the web app imports is watched for changes", () => {
  const inputs = JSON.parse(/const BUILD_INPUTS = (\[.*?\]);/s.exec(readFileSync(path.join(REPO, "scripts/quickstart.mjs"), "utf8"))[1]);
  const files = (dir) => readdirSync(path.join(REPO, dir), { recursive: true }).map((f) => path.join(dir, f)).filter((f) => /\.(ts|tsx|mts|css)$/.test(f));
  const outside = [];
  let seen = 0;
  for (const file of [...files("app"), ...files("lib"), "instrumentation.ts", "next.config.ts", "proxy.ts"])
    for (const [, spec] of readFileSync(path.join(REPO, file), "utf8").matchAll(/(?:from|import|import\()\s*["']((?:@\/|\.)[^"']+)["']/g)) {
      seen++;
      const target = spec.startsWith("@/") ? spec.slice(2) : path.join(path.dirname(file), spec);
      if (!inputs.some((i) => target === i || target.startsWith(`${i}/`) || `${target}.ts` === i)) outside.push(`${file} imports ${spec}`);
    }
  assert.ok(seen > 500, `read ${seen} imports`);
  assert.deepEqual(outside, []);
});
