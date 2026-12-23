#!/usr/bin/env node
// Stages the standalone GitHub Pages site from site/ plus the sharing picture from docs/assets/ into a clean output
// directory, then checks that every local file and #anchor its pages point at is there.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE_DIR = path.join(ROOT, "site");
const DOCS_ASSETS_DIR = path.join(ROOT, "docs", "assets");
const SITE_URL = "https://liminalworksinc.github.io/align/";

const SHARED_ASSETS = ["social-preview.png"];
const PAGES = ["index.html", "evidence/index.html"];

function parseOutDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (arg.startsWith("--out=")) {
      return path.resolve(arg.slice("--out=".length));
    }
  }
  return path.join(ROOT, ".pages-dist");
}

const outDir = parseOutDir(process.argv.slice(2));

if (!existsSync(SITE_DIR)) {
  console.error(`stage-pages: missing site directory at ${SITE_DIR}`);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

cpSync(SITE_DIR, outDir, { recursive: true });

const outAssetsDir = path.join(outDir, "assets");
mkdirSync(outAssetsDir, { recursive: true });

for (const filename of SHARED_ASSETS) {
  const src = path.join(DOCS_ASSETS_DIR, filename);
  if (!existsSync(src) || !statSync(src).isFile()) {
    console.error(`stage-pages: missing required shared asset docs/assets/${filename}`);
    process.exit(1);
  }
  cpSync(src, path.join(outAssetsDir, filename));
}

const requiredOutputs = [
  ...PAGES,
  "styles.css",
  "app.js",
  ".nojekyll",
  ...SHARED_ASSETS.map((name) => path.join("assets", name)),
];

for (const rel of requiredOutputs) {
  const full = path.join(outDir, rel);
  if (!existsSync(full)) {
    console.error(`stage-pages: expected staged output missing: ${rel}`);
    process.exit(1);
  }
}

let targets = 0;
const broken = [];
for (const page of PAGES) {
  const html = readFileSync(path.join(outDir, page), "utf8");
  for (const [, link, meta] of html.matchAll(/\b(?:href|src)="([^"]+)"|\bcontent="(https:[^"]+)"/g)) {
    const address = link ?? meta;
    const url = new URL(address, SITE_URL + page);
    if (!url.href.startsWith(SITE_URL)) continue;
    const rel = decodeURIComponent(url.href.slice(SITE_URL.length).split(/[?#]/)[0]);
    const file = path.join(outDir, rel === "" || rel.endsWith("/") ? `${rel}index.html` : rel);
    const id = decodeURIComponent(url.hash.slice(1));
    targets++;
    if (!existsSync(file) || !statSync(file).isFile()) broken.push(`${page}: no file for ${address}`);
    else if (id && !readFileSync(file, "utf8").includes(`id="${id}"`)) broken.push(`${page}: no element for ${address}`);
  }
}
if (broken.length) {
  for (const b of broken) console.error(`stage-pages: ${b}`);
  process.exit(1);
}

console.log(`stage-pages: staged ${requiredOutputs.length} core files into ${outDir}; ${targets} local addresses lead somewhere`);
