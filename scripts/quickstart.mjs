#!/usr/bin/env node
// Align local quickstart launcher (Node.js 24+, no packages needed to start it).
// Installs the web app's packages and builds it when needed, starts Align in
// local mode, waits for /api/v2/health, extracts the one-time sign-in URL from
// <data>/v2/sign-in.txt, and opens the prefilled sign-in page.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No usage reports to the framework's maker, from the builds or the server this starts (docs/trust/subprocessors.md).
process.env.NEXT_TELEMETRY_DISABLED ??= "1";

const MIN_NODE_MAJOR = 24;
const DEFAULT_PORT = 3100;
const DEFAULT_EMAIL = "owner@align.localhost";
const HEALTH_TIMEOUT_MS = 90_000;
/** How long the server gets to finish what it is doing once it is asked to stop. */
const STOP_TIMEOUT_MS = 2_000;
const SIGN_IN_NEXT = "/app?sample=1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** What the web app's build reads. */
const BUILD_INPUTS = ["app", "lib", "public", "docs/trust", "docs/RETENTION.md", "instrumentation.ts", "next.config.ts", "package.json", "package-lock.json", "proxy.ts", "tsconfig.json"];
/** Written after a build finishes: the fingerprint of the code it was made from. A build starts by clearing `.next`, so
 *  one that was interrupted leaves none. */
const BUILD_MARK = path.join(ROOT, ".next", "align-build");
/** Next.js writes this at the end of a build and doesn't start without it; the installer removes it after an update. */
const BUILD_ID = path.join(ROOT, ".next", "BUILD_ID");
/** npm writes this list last, so without it an installation was cut short. */
const INSTALLED = path.join(ROOT, "node_modules", ".package-lock.json");

function printHelp() {
  console.log(`Align Quickstart - start Align locally and open a prefilled sign-in link.

Usage:
  npm run quickstart [-- [options]]
  node scripts/quickstart.mjs [options]

Options:
  --port <port>   Port to bind on 127.0.0.1 (default: PORT env or ${DEFAULT_PORT})
  --email <addr>  Local owner email (default: ALIGN_LOCAL_OWNER_EMAIL or ${DEFAULT_EMAIL})
  --no-open       Do not open the sign-in URL in a browser automatically
  --dev           For contributors: run the development server, which shows your edits at once
  -h, --help      Show this help message and exit

Environment overrides:
  PORT, ALIGN_DATA_DIR, ALIGN_LOCAL_OWNER_EMAIL, ALIGN_NO_BROWSER=1`);
}

function parseArgs(argv) {
  let portRaw = process.env.PORT || String(DEFAULT_PORT);
  let email = (process.env.ALIGN_LOCAL_OWNER_EMAIL || DEFAULT_EMAIL).trim().toLowerCase();
  let noOpen = process.env.ALIGN_NO_BROWSER === "1";
  let dev = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-open" || arg === "--no-browser") {
      noOpen = true;
    } else if (arg === "--dev") {
      dev = true;
    } else if (arg === "--prod") {
      dev = false; // the default now, and still accepted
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
  return { port, email, noOpen, dev, help };
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    console.error(`quickstart: found Node.js v${process.versions.node}, but Node.js ${MIN_NODE_MAJOR} or later is required.`);
    console.error(`Install Node.js ${MIN_NODE_MAJOR}+ via nvm (nvm install ${MIN_NODE_MAJOR}), fnm, Homebrew (brew install node@${MIN_NODE_MAJOR}), or https://nodejs.org/.`);
    process.exit(1);
  }
}

/** Run a command to its end, or stop here. `quiet`: its output is shown only when it fails. */
function runSyncOrExit(cmd, args, label, { quiet = false } = {}) {
  console.log(`==> ${label}`);
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: quiet ? ["inherit", "pipe", "pipe"] : "inherit", maxBuffer: Infinity });
  if (res.error) {
    console.error(`quickstart: failed to run ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    if (quiet) process.stderr.write(Buffer.concat([res.stdout, res.stderr]));
    console.error(`quickstart: ${cmd} ${args.join(" ")} failed with exit code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function ensureInstalled() {
  if (existsSync(INSTALLED)) return;
  runSyncOrExit(npmCommand(), ["ci"], "Installing the web app's packages (npm ci)");
}

/** A fingerprint of the files in BUILD_INPUTS: their names and contents. Hidden files (.DS_Store) are left out. */
function codeFingerprint() {
  const hash = createHash("sha256");
  const add = (rel) => {
    const file = path.join(ROOT, rel);
    const st = statSync(file, { throwIfNoEntry: false });
    if (st?.isDirectory()) {
      for (const name of readdirSync(file).sort()) if (!name.startsWith(".")) add(path.join(rel, name));
    } else if (st) {
      hash.update(JSON.stringify([rel, createHash("sha256").update(readFileSync(file)).digest("hex")]));
    }
  };
  for (const rel of BUILD_INPUTS) add(rel);
  return hash.digest("hex");
}

/** The fingerprint of the code the build here was made from, or null without a finished build. */
const builtFrom = () => (existsSync(BUILD_MARK) ? readFileSync(BUILD_MARK, "utf8") : null);

/** Build the web app, unless the build here was made from this very code. */
function ensureBuilt() {
  const code = codeFingerprint();
  if (existsSync(BUILD_ID) && builtFrom() === code) return;
  rmSync(BUILD_MARK, { force: true });
  runSyncOrExit(npmCommand(), ["run", "build"], "Building the web app. This takes about a minute, or a few on a busy computer, once after each install or update.", { quiet: true });
  writeFileSync(BUILD_MARK, code);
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

/** A server that was killed can't remove its pid file (lib/startup.ts). Left there, it would stop the next start once
 *  another process has that number. */
function removePidFile(pid) {
  const file = path.join(dataDirPath(), ".pid");
  if (existsSync(file) && readFileSync(file, "utf8").trim() === String(pid)) rmSync(file, { force: true });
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

function printSummary({ base, signInUrl, opened, alreadyRunning, outdated }) {
  console.log("");
  console.log(alreadyRunning ? `Align is already running at ${base}` : `Align is running locally at ${base}`);
  if (outdated) console.log("Align was updated after this one was started. To use the new version, press Ctrl+C where it runs, then start it again.");
  console.log("");
  console.log(`  Web app:      ${base}`);
  console.log(`  Sign-in URL:  ${signInUrl}`);
  console.log("");
  console.log("To connect your coding agents, in another terminal:");
  console.log(`  align login --server ${base} && align install`);
  console.log("Then, in a project's folder (until this is done, your agents get nothing from Align):");
  console.log(`  align share --dir --workspace "<workspace>" --goal "<goal title>"`);
  console.log("Once you are signed in, Home shows these lines filled in with your workspace and goal.");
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

  const base = `http://127.0.0.1:${opts.port}`;

  if (await isAlignHealthy(base)) {
    const signInUrl = await resolveSignInUrl(base, opts.email, Date.now());
    const opened = shouldAutoOpen(opts.noOpen) ? openBrowser(signInUrl) : false;
    // The development server shows changed code by itself.
    const outdated = !opts.dev && builtFrom() !== null && builtFrom() !== codeFingerprint();
    printSummary({ base, signInUrl, opened, alreadyRunning: true, outdated });
    return;
  }

  if (await isPortListening(opts.port)) {
    console.error(`quickstart: port ${opts.port} is already in use by another process.`);
    console.error(`Choose a different port: PORT=${opts.port + 1} npm run quickstart`);
    process.exit(1);
  }

  ensureInstalled();
  if (!opts.dev) ensureBuilt();

  const nextBin = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "next.cmd" : "next");
  const mode = opts.dev ? "dev" : "start";
  const bootStartMs = Date.now();

  console.log(`==> Starting Align${opts.dev ? " (development server)" : ""} on ${base}`);
  const server = spawn(nextBin, [mode, "-H", "127.0.0.1", "-p", String(opts.port)], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(opts.port) },
    stdio: "inherit",
  });

  let exited = false;
  let exitCode = 0;
  const ended = new Promise((resolve) => {
    server.on("exit", (code, signal) => {
      exited = true;
      exitCode = signal ? 1 : (code ?? 0);
      if (signal) removePidFile(server.pid);
      resolve();
    });
  });

  // Next.js waits for every open connection before it ends, and an open workspace page keeps one for its live updates:
  // the server gets a moment for the rest, then it is ended. The development server closes them itself.
  let stopping = false;
  const stop = (sig) => {
    if (stopping || exited) return;
    stopping = true;
    server.kill(sig);
    if (!opts.dev) setTimeout(() => server.kill("SIGKILL"), STOP_TIMEOUT_MS);
  };
  // One Ctrl+C can arrive twice: from the terminal and from npm, which passes it on.
  let asked = false;
  for (const sig of ["SIGINT", "SIGTERM"])
    process.on(sig, () => {
      asked = true;
      stop(sig);
    });

  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline && !exited && !stopping) {
    if (await isAlignHealthy(base)) {
      ready = true;
      break;
    }
    await sleep(500);
  }

  if (!ready && !exited && !stopping) {
    console.error(`quickstart: Align did not become healthy at ${base}/api/v2/health within ${HEALTH_TIMEOUT_MS / 1000}s.`);
    stop("SIGTERM");
  }
  if (ready && !stopping) {
    const signInUrl = await resolveSignInUrl(base, opts.email, bootStartMs);
    const opened = shouldAutoOpen(opts.noOpen) ? openBrowser(signInUrl) : false;
    printSummary({ base, signInUrl, opened, alreadyRunning: false });
  }

  await ended;
  process.exit(asked ? 0 : exitCode || (ready ? 0 : 1));
}

main().catch((err) => {
  console.error(`quickstart: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
