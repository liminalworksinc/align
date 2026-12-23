#!/usr/bin/env node
// Automated README screenshot capture script using puppeteer-core.
// Connects to a running local Align server, captures crisp 2x dark & light PNGs
// for the landing preview, Northstar proposals, and Teammate requests into docs/assets/.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = 3100;
const DEFAULT_EMAIL = "owner@align.localhost";
const DEFAULT_OUT = path.join(ROOT, "docs", "assets");
const VALID_THEMES = new Set(["dark", "light"]);
const VALID_TARGETS = new Set(["landing", "proposals", "inbox"]);

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

function printHelp() {
  console.log(`Align README Asset Capture - capture dark & light PNG screenshots from a local Align server.

Usage:
  node scripts/capture-readme-assets.mjs [options]

Options:
  --url <origin>    Running Align server origin (default: http://127.0.0.1:<port>)
  --port <port>     Local server port if --url is omitted (default: PORT env or ${DEFAULT_PORT})
  --out <dir>       Output directory for PNG assets (default: docs/assets)
  --data-dir <dir>  Align data directory containing v2/sign-in.txt (default: ALIGN_DATA_DIR or data)
  --email <addr>    Local owner email for OTP sign-in (default: ${DEFAULT_EMAIL})
  --chrome <path>   Explicit Chrome or Chromium executable path (default: CHROME_PATH or auto-detect)
  --themes <list>   Comma-separated themes: dark,light (default: dark,light)
  --only <list>     Comma-separated views: landing,proposals,inbox (default: landing,proposals,inbox)
  --width <px>      Viewport width in CSS pixels (default: 1280)
  --height <px>     Viewport height in CSS pixels (default: 800)
  --dpr <n>         Device scale factor (default: 2)
  -h, --help        Show this help message and exit`);
}

function parseCsvSet(value, allowed, flagName) {
  const items = value
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) {
    console.error(`capture-readme-assets: ${flagName} must not be empty`);
    process.exit(2);
  }
  for (const item of items) {
    if (!allowed.has(item)) {
      console.error(`capture-readme-assets: unsupported ${flagName} value "${item}"`);
      process.exit(2);
    }
  }
  return items;
}

function parsePositiveInt(value, flagName) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`capture-readme-assets: ${flagName} must be a positive integer (got "${value}")`);
    process.exit(2);
  }
  return n;
}

function parseArgs(argv) {
  let url = "";
  let portRaw = process.env.PORT || String(DEFAULT_PORT);
  let outDir = DEFAULT_OUT;
  let dataDir = process.env.ALIGN_DATA_DIR || path.join(ROOT, "data");
  let email = (process.env.ALIGN_LOCAL_OWNER_EMAIL || DEFAULT_EMAIL).trim().toLowerCase();
  let chromePath = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || "";
  let themes = ["dark", "light"];
  let targets = ["landing", "proposals", "inbox"];
  let width = 1280;
  let height = 800;
  let dpr = 2;
  let help = false;

  const takeValue = (i, flag) => {
    if (i + 1 >= argv.length) {
      console.error(`capture-readme-assets: missing value for ${flag}`);
      process.exit(2);
    }
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--url") {
      url = takeValue(i++, "--url");
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else if (arg === "--port") {
      portRaw = takeValue(i++, "--port");
    } else if (arg.startsWith("--port=")) {
      portRaw = arg.slice("--port=".length);
    } else if (arg === "--out") {
      outDir = path.resolve(takeValue(i++, "--out"));
    } else if (arg.startsWith("--out=")) {
      outDir = path.resolve(arg.slice("--out=".length));
    } else if (arg === "--data-dir") {
      dataDir = path.resolve(takeValue(i++, "--data-dir"));
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = path.resolve(arg.slice("--data-dir=".length));
    } else if (arg === "--email") {
      email = takeValue(i++, "--email").trim().toLowerCase();
    } else if (arg.startsWith("--email=")) {
      email = arg.slice("--email=".length).trim().toLowerCase();
    } else if (arg === "--chrome") {
      chromePath = takeValue(i++, "--chrome");
    } else if (arg.startsWith("--chrome=")) {
      chromePath = arg.slice("--chrome=".length);
    } else if (arg === "--themes") {
      themes = parseCsvSet(takeValue(i++, "--themes"), VALID_THEMES, "--themes");
    } else if (arg.startsWith("--themes=")) {
      themes = parseCsvSet(arg.slice("--themes=".length), VALID_THEMES, "--themes");
    } else if (arg === "--only") {
      targets = parseCsvSet(takeValue(i++, "--only"), VALID_TARGETS, "--only");
    } else if (arg.startsWith("--only=")) {
      targets = parseCsvSet(arg.slice("--only=".length), VALID_TARGETS, "--only");
    } else if (arg === "--width") {
      width = parsePositiveInt(takeValue(i++, "--width"), "--width");
    } else if (arg.startsWith("--width=")) {
      width = parsePositiveInt(arg.slice("--width=".length), "--width");
    } else if (arg === "--height") {
      height = parsePositiveInt(takeValue(i++, "--height"), "--height");
    } else if (arg.startsWith("--height=")) {
      height = parsePositiveInt(arg.slice("--height=".length), "--height");
    } else if (arg === "--dpr") {
      dpr = parsePositiveInt(takeValue(i++, "--dpr"), "--dpr");
    } else if (arg.startsWith("--dpr=")) {
      dpr = parsePositiveInt(arg.slice("--dpr=".length), "--dpr");
    } else {
      console.error(`capture-readme-assets: unknown option: ${arg} (run with --help for usage)`);
      process.exit(2);
    }
  }

  const port = Number(portRaw);
  if (!url && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    console.error(`capture-readme-assets: invalid port "${portRaw}"`);
    process.exit(2);
  }
  const baseUrl = (url || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  return {
    baseUrl,
    outDir,
    dataDir: path.isAbsolute(dataDir) ? dataDir : path.resolve(ROOT, dataDir),
    email,
    chromePath,
    themes,
    targets,
    width,
    height,
    dpr,
    help,
  };
}

function findChrome(explicitPath) {
  if (explicitPath) {
    if (existsSync(explicitPath)) return explicitPath;
    throw new Error(`Chrome executable not found at ${explicitPath}`);
  }
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Could not find Chrome or Chromium. Pass --chrome <path> or set CHROME_PATH.");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function verifyHealth(baseUrl) {
  const res = await fetch(`${baseUrl}/api/v2/health`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) {
    throw new Error(`Health check failed at ${baseUrl}/api/v2/health (HTTP ${res.status})`);
  }
}

async function fetchLocalOtpCode(baseUrl, dataDir, email) {
  const res = await fetch(`${baseUrl}/api/v2/auth/email-otp/send-verification-otp`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ email, type: "sign-in" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Could not request sign-in code (HTTP ${res.status}${body.message ? `: ${body.message}` : ""})`);
  }

  const signInFile = path.join(dataDir, "v2", "sign-in.txt");
  for (let i = 0; i < 15; i++) {
    if (existsSync(signInFile)) {
      const content = readFileSync(signInFile, "utf8");
      const match = /[?&]code=(\d{6})/.exec(content);
      if (match) return match[1];
    }
    await sleep(200);
  }
  throw new Error(`No 6-digit code found in ${signInFile}. Pass --data-dir if Align uses a custom ALIGN_DATA_DIR.`);
}

async function signInInBrowser(page, baseUrl, email, otp) {
  await page.goto(`${baseUrl}/app/sign-in`, { waitUntil: "networkidle2" });
  const result = await page.evaluate(
    async (addr, code) => {
      const res = await fetch("/api/v2/auth/sign-in/email-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: addr, otp: code }),
      });
      return { ok: res.ok, status: res.status };
    },
    email,
    otp,
  );
  if (!result.ok) {
    throw new Error(`OTP sign-in failed in browser (HTTP ${result.status})`);
  }
}

async function ensureNorthstarWorkspace(page) {
  const wsId = await page.evaluate(async () => {
    const listRes = await fetch("/api/v2/workspaces");
    if (listRes.ok) {
      const data = await listRes.json();
      const existing = (data.workspaces || []).find((w) => typeof w?.name === "string" && w.name.includes("Northstar"));
      if (existing?.id) return existing.id;
    }
    const createRes = await fetch("/api/v2/workspaces/sample", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!createRes.ok) {
      throw new Error(`Failed to create Northstar sample workspace (HTTP ${createRes.status})`);
    }
    const created = await createRes.json();
    return created?.workspace?.id ?? created?.id ?? null;
  });
  if (!wsId) {
    throw new Error("Could not resolve a Northstar workspace ID");
  }
  return wsId;
}

async function capturePage(page, url, outPath, theme) {
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
  await page.goto(url, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
  });
  await sleep(300);
  await page.screenshot({ path: outPath, type: "png", fullPage: false });
  console.log(`captured ${path.relative(ROOT, outPath)} (${theme})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const chrome = findChrome(opts.chromePath);
  await verifyHealth(opts.baseUrl);
  mkdirSync(opts.outDir, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ["--no-first-run", "--no-default-browser-check", "--disable-gpu"],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: opts.width, height: opts.height, deviceScaleFactor: opts.dpr });

    // 1. Capture public landing page before signing in.
    if (opts.targets.includes("landing")) {
      for (const theme of opts.themes) {
        const file = path.join(opts.outDir, `preview-landing-${theme}.png`);
        await capturePage(page, `${opts.baseUrl}/`, file, theme);
      }
    }

    // 2. Sign in and capture authenticated product surfaces.
    const needsAuth = opts.targets.includes("proposals") || opts.targets.includes("inbox");
    if (needsAuth) {
      const otp = await fetchLocalOtpCode(opts.baseUrl, opts.dataDir, opts.email);
      await signInInBrowser(page, opts.baseUrl, opts.email, otp);
      const wsId = await ensureNorthstarWorkspace(page);

      if (opts.targets.includes("proposals")) {
        for (const theme of opts.themes) {
          const file = path.join(opts.outDir, `preview-proposals-${theme}.png`);
          await capturePage(page, `${opts.baseUrl}/app/w/${encodeURIComponent(wsId)}/requests`, file, theme);
        }
      }

      if (opts.targets.includes("inbox")) {
        for (const theme of opts.themes) {
          const file = path.join(opts.outDir, `preview-inbox-${theme}.png`);
          await capturePage(page, `${opts.baseUrl}/app/inbox?workspace_id=${encodeURIComponent(wsId)}`, file, theme);
        }
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(`capture-readme-assets: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
