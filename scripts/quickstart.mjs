#!/usr/bin/env node
// Align local quickstart launcher (Node.js 24+, no packages needed to start it).
// Ensures root dependencies and packages/align-agent/dist/cli.js are ready,
// starts Align in local mode, waits for /api/v2/health, extracts the one-time
// sign-in URL from <data>/v2/sign-in.txt, and opens the prefilled sign-in page.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No usage reports to the framework's maker, from the builds or the server this starts (docs/trust/subprocessors.md).
process.env.NEXT_TELEMETRY_DISABLED ??= "1";

const MIN_NODE_MAJOR = 24;
const DEFAULT_PORT = 3100;
const DEFAULT_EMAIL = "owner@align.localhost";
const HEALTH_TIMEOUT_MS = 90_000;
const SIGN_IN_NEXT = "/app?sample=1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_DIR = path.join(ROOT, "packages", "align-agent");
const AGENT_CLI = path.join(AGENT_DIR, "dist", "cli.js");

function printHelp() {
  console.log(`Align Quickstart - start Align locally and open a prefilled sign-in link.

Usage:
  npm run quickstart [-- [options]]
  node scripts/quickstart.mjs [options]

Options:
  --port <port>   Port to bind on 127.0.0.1 (default: PORT env or ${DEFAULT_PORT})
  --email <addr>  Local owner email (default: ALIGN_LOCAL_OWNER_EMAIL or ${DEFAULT_EMAIL})
  --prod          Run production server (next start) instead of next dev
  --no-open       Do not open the sign-in URL in a browser automatically
  -h, --help      Show this help message and exit

Environment overrides:
  PORT, ALIGN_DATA_DIR, ALIGN_LOCAL_OWNER_EMAIL, ALIGN_NO_BROWSER=1`);
}

function parseArgs(argv) {
  let portRaw = process.env.PORT || String(DEFAULT_PORT);
  let email = (process.env.ALIGN_LOCAL_OWNER_EMAIL || DEFAULT_EMAIL).trim().toLowerCase();
  let noOpen = process.env.ALIGN_NO_BROWSER === "1";
  let prod = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-open" || arg === "--no-browser") {
      noOpen = true;
    } else if (arg === "--prod") {
      prod = true;
    } else if (arg === "--port") {
      if (i + 1 >= argv.length) {
        console.error("quickstart: missing value for --port");
        process.exit(2);
      }
      portRaw = argv[++i];
    } else if (arg.startsWith("--port=")) {
      portRaw = arg.slice("--port=".length);
    } else if (arg === "--email") {
      if (i + 1 >= argv.length) {
        console.error("quickstart: missing value for --email");
        process.exit(2);
      }
      email = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith("--email=")) {
      email = arg.slice("--email=".length).trim().toLowerCase();
    } else {
      console.error(`quickstart: unknown option: ${arg} (run with --help for usage)`);
      process.exit(2);
    }
  }

  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`quickstart: invalid port "${portRaw}" (expected an integer from 1 to 65535)`);
    process.exit(2);
  }
  if (!email || !email.includes("@")) {
    console.error(`quickstart: invalid email "${email}"`);
    process.exit(2);
  }
  return { port, email, noOpen, prod, help };
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    console.error(`quickstart: found Node.js v${process.versions.node}, but Node.js ${MIN_NODE_MAJOR} or later is required.`);
    console.error(`Install Node.js ${MIN_NODE_MAJOR}+ via nvm (nvm install ${MIN_NODE_MAJOR}), fnm, Homebrew (brew install node@${MIN_NODE_MAJOR}), or https://nodejs.org/.`);
    process.exit(1);
  }
}

function runSyncOrExit(cmd, args, cwd, label) {
  console.log(`==> ${label}`);
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (res.error) {
    console.error(`quickstart: failed to run ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`quickstart: ${label} failed with exit code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function ensureBuilt(prod) {
  const npm = npmCommand();
  if (!existsSync(path.join(ROOT, "node_modules"))) {
    runSyncOrExit(npm, ["ci"], ROOT, "Installing root dependencies (npm ci)");
  }
  if (!existsSync(AGENT_CLI)) {
    if (!existsSync(path.join(AGENT_DIR, "node_modules"))) {
      runSyncOrExit(npm, ["ci"], AGENT_DIR, "Installing align CLI dependencies");
    }
    runSyncOrExit(npm, ["run", "build"], AGENT_DIR, "Building packages/align-agent/dist/cli.js");
    if (!existsSync(AGENT_CLI)) {
      console.error(`quickstart: expected ${AGENT_CLI} after build, but it was not found.`);
      process.exit(1);
    }
  }
  if (prod && !existsSync(path.join(ROOT, ".next", "BUILD_ID"))) {
    runSyncOrExit(npm, ["run", "build"], ROOT, "Building Next.js production bundle (npm run build)");
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function isAlignHealthy(base) {
  try {
    const res = await fetch(`${base}/api/v2/health`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && data.ok === true);
  } catch {
    return false;
  }
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (listening) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function dataDirPath() {
  const configured = process.env.ALIGN_DATA_DIR;
  if (!configured) return path.join(ROOT, "data");
  return path.isAbsolute(configured) ? configured : path.resolve(ROOT, configured);
}

function signInFilePath() {
  return path.join(dataDirPath(), "v2", "sign-in.txt");
}

function extractSignInUrl(text, expectedOrigin) {
  const match = /https?:\/\/[^\s]+/.exec(text);
  if (!match) return null;
  try {
    const parsed = new URL(match[0]);
    if (expectedOrigin && parsed.origin !== expectedOrigin) return null;
    if (!parsed.searchParams.get("email") || !parsed.searchParams.get("code")) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readFreshSignInUrl(filePath, expectedOrigin, minMtimeMs) {
  if (!existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (minMtimeMs && st.mtimeMs < minMtimeMs) return null;
    const raw = readFileSync(filePath, "utf8");
    return extractSignInUrl(raw, expectedOrigin);
  } catch {
    return null;
  }
}

async function requestFreshSignInCode(base, email) {
  try {
    const res = await fetch(`${base}/api/v2/auth/email-otp/send-verification-otp`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ email, type: "sign-in" }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function resolveSignInUrl(base, email, bootStartMs) {
  const filePath = signInFilePath();
  // First check if startup already wrote a fresh local-owner link.
  let parsed = readFreshSignInUrl(filePath, base, bootStartMs - 2_000);
  if (!parsed) {
    const beforeRequestMs = Date.now();
    const sent = await requestFreshSignInCode(base, email);
    if (sent) {
      for (let i = 0; i < 15; i++) {
        parsed = readFreshSignInUrl(filePath, base, beforeRequestMs - 2_000);
        if (parsed) break;
        await sleep(200);
      }
    }
  }
  if (!parsed) {
    // Fall back to any existing matching sign-in.txt entry even if older.
    parsed = readFreshSignInUrl(filePath, base, 0);
  }
  if (!parsed) {
    const fallback = new URL("/app/sign-in", base);
    fallback.searchParams.set("email", email);
    fallback.searchParams.set("next", SIGN_IN_NEXT);
    return fallback.toString();
  }
  parsed.searchParams.set("next", SIGN_IN_NEXT);
  return parsed.toString();
}

function openBrowser(url) {
  let cmd = null;
  let args = [url];
  if (process.platform === "darwin") {
    cmd = "open";
  } else if (process.platform === "linux") {
    cmd = "xdg-open";
  } else if (process.platform === "win32") {
    cmd = "cmd";
    args = ["/c", "start", "", url];
  }
  if (!cmd) return false;
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function shouldAutoOpen(noOpen) {
  if (noOpen) return false;
  if (process.env.CI === "true" || process.env.CI === "1") return false;
  return Boolean(process.stdout.isTTY);
}

function printSummary({ base, port, signInUrl, opened, alreadyRunning }) {
  console.log("");
  console.log(alreadyRunning ? `Align is already running at ${base}` : `Align is running locally at ${base}`);
  console.log("");
  console.log(`  Web app:      ${base}`);
  console.log(`  Sign-in URL:  ${signInUrl}`);
  console.log(`  Pair CLI:     align login --server http://127.0.0.1:${port} && align install`);
  console.log(`  Then share a folder's new sessions toward a goal, or your agent gets nothing from Align:`);
  console.log(`                align goals && align share --dir --goal "<goal title>"`);
  console.log("");
  if (opened) {
    console.log("Opened the prefilled sign-in link in your browser. Click Sign in to enter Align.");
  } else {
    console.log("Open the Sign-in URL above in your browser and click Sign in to enter Align.");
  }
  if (!alreadyRunning) {
    console.log("Press Ctrl+C to stop the local server.");
  }
  console.log("");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  checkNodeVersion();
  ensureBuilt(opts.prod);

  const base = `http://127.0.0.1:${opts.port}`;

  if (await isAlignHealthy(base)) {
    const signInUrl = await resolveSignInUrl(base, opts.email, Date.now());
    const opened = shouldAutoOpen(opts.noOpen) ? openBrowser(signInUrl) : false;
    printSummary({ base, port: opts.port, signInUrl, opened, alreadyRunning: true });
    return;
  }

  if (await isPortListening(opts.port)) {
    console.error(`quickstart: port ${opts.port} is already in use by another process.`);
    console.error(`Choose a different port: PORT=${opts.port + 1} npm run quickstart`);
    process.exit(1);
  }

  const nextBin = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "next.cmd" : "next");
  const mode = opts.prod ? "start" : "dev";
  const bootStartMs = Date.now();

  console.log(`==> Starting Align local server (${mode}) on ${base}`);
  const server = spawn(nextBin, [mode, "-H", "127.0.0.1", "-p", String(opts.port)], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(opts.port) },
    stdio: "inherit",
  });

  let exited = false;
  let exitCode = 0;
  server.on("exit", (code, signal) => {
    exited = true;
    exitCode = signal ? 1 : (code ?? 0);
  });

  const forwardSignal = (sig) => {
    if (!exited) {
      try {
        server.kill(sig);
      } catch {}
    }
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline && !exited) {
    if (await isAlignHealthy(base)) {
      ready = true;
      break;
    }
    await sleep(500);
  }

  if (!ready) {
    if (!exited) {
      console.error(`quickstart: Align did not become healthy at ${base}/api/v2/health within ${HEALTH_TIMEOUT_MS / 1000}s.`);
      forwardSignal("SIGTERM");
    }
    process.exit(exitCode || 1);
  }

  const signInUrl = await resolveSignInUrl(base, opts.email, bootStartMs);
  const opened = shouldAutoOpen(opts.noOpen) ? openBrowser(signInUrl) : false;
  printSummary({ base, port: opts.port, signInUrl, opened, alreadyRunning: false });

  await new Promise((resolve) => {
    if (exited) return resolve();
    server.once("exit", resolve);
  });
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(`quickstart: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
