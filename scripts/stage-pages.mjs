#!/usr/bin/env node
// Stages the standalone GitHub Pages site from site/ plus shared PNG/GIF assets
// from docs/assets/ into a clean output directory without duplicating tracked images.

import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE_DIR = path.join(ROOT, "site");
const DOCS_ASSETS_DIR = path.join(ROOT, "docs", "assets");

const SHARED_ASSETS = [
  "align-banner-dark.png",
  "align-banner-light.png",
  "social-preview.png",
  "align-demo.gif",
  "preview-landing-dark.png",
  "preview-landing-light.png",
  "preview-inbox-dark.png",
  "preview-inbox-light.png",
];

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
  "index.html",
  "styles.css",
  "app.js",
  ".nojekyll",
  path.join("assets", "align-demo.mp4"),
  ...SHARED_ASSETS.map((name) => path.join("assets", name)),
];

for (const rel of requiredOutputs) {
  const full = path.join(outDir, rel);
  if (!existsSync(full)) {
    console.error(`stage-pages: expected staged output missing: ${rel}`);
    process.exit(1);
  }
}

console.log(`stage-pages: staged ${requiredOutputs.length} core files into ${outDir}`);
