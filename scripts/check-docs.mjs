#!/usr/bin/env node
// Lightweight documentation hygiene check:
// 1. Verifies zero broken relative markdown links in README.md, AGENTS.md, CLAUDE.md, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, and active docs/.
// 2. Verifies zero leaked local user paths or file-scheme URLs in README.md, AGENTS.md, CLAUDE.md, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, and all docs/.
// 3. Verifies removed scaffolding directories (components/, .literate/, flavors/, skills/) are absent.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const ACTIVE_SKIP_DIRS = new Set(["archive"]);
const FORBIDDEN_DIRS = ["components", ".literate", "flavors", "skills"];

function walkMarkdown(dir, { skipDirs = new Set() } = {}) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      out.push(...walkMarkdown(full, { skipDirs }));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

function stripCode(md) {
  // Replace fenced code blocks and inline code spans with spaces while preserving newlines for line numbers.
  const withoutFences = md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, (m) => m.replace(/[^\n]/g, " "));
  return withoutFences.replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

const failures = [];

for (const dir of FORBIDDEN_DIRS) {
  if (existsSync(path.join(ROOT, dir))) {
    failures.push(`forbidden directory still exists: ${dir}/`);
  }
}

const rootDocs = [
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "packages/align-agent/README.md",
]
  .map((f) => path.join(ROOT, f))
  .filter((f) => existsSync(f));

const activeDocFiles = [...rootDocs, ...walkMarkdown(path.join(ROOT, "docs"), { skipDirs: ACTIVE_SKIP_DIRS })];
const allDocFiles = [...rootDocs, ...walkMarkdown(path.join(ROOT, "docs"))];

// 1. Check relative markdown links in active docs
const LINK_RE = /!?\[[^\]]*\]\(([^)]+)\)/g;
let linkCount = 0;

for (const file of activeDocFiles) {
  const raw = readFileSync(file, "utf8");
  const clean = stripCode(raw);
  const relFile = path.relative(ROOT, file);
  let match;
  while ((match = LINK_RE.exec(clean)) !== null) {
    let target = match[1].trim();
    if (!target) continue;
    if (target.startsWith("<") && target.endsWith(">")) {
      target = target.slice(1, -1).trim();
    } else {
      // Strip optional markdown link title: path "title"
      const spaceIdx = target.search(/\s+/);
      if (spaceIdx !== -1) target = target.slice(0, spaceIdx);
    }
    if (
      target.startsWith("#") ||
      target.startsWith("/") ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)
    ) {
      continue;
    }
    const cleanPath = decodeURIComponent(target.split("#")[0].split("?")[0]);
    if (!cleanPath) continue;
    linkCount++;
    const resolved = path.resolve(path.dirname(file), cleanPath);
    if (!existsSync(resolved) || (!statSync(resolved).isFile() && !statSync(resolved).isDirectory())) {
      const line = lineNumberAt(raw, match.index);
      failures.push(`${relFile}:${line}: broken relative link -> ${target}`);
    }
  }
}

// 2. Check for leaked local paths or file-scheme URLs across all docs
const LEAK_RE = /\/Users\/|file:\/\/\//g;
for (const file of allDocFiles) {
  const raw = readFileSync(file, "utf8");
  const relFile = path.relative(ROOT, file);
  let match;
  while ((match = LEAK_RE.exec(raw)) !== null) {
    const line = lineNumberAt(raw, match.index);
    failures.push(`${relFile}:${line}: leaked local path or file URL (${match[0]})`);
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL  ${f}`);
  console.error(`check-docs: ${failures.length} problem(s) found`);
  process.exit(1);
}

console.log(
  `check-docs: ok (${activeDocFiles.length} active docs, ${linkCount} relative links, ${allDocFiles.length} files scanned for path leaks)`
);
