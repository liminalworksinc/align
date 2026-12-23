#!/usr/bin/env node
// Lightweight documentation hygiene check:
// 1. Verifies zero broken relative markdown links, HTML src/srcset/href paths and #anchors in README.md, AGENTS.md, CLAUDE.md, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, the packages' README.md, active docs/ and design/, and specs/.
// 2. Verifies zero leaked local user paths or file-scheme URLs in README.md, AGENTS.md, CLAUDE.md, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, all docs/, and specs/.
// 3. Verifies removed scaffolding directories (components/, .literate/, flavors/, skills/) are absent.
// 4. Verifies README drift guards across README.md and all docs/i18n/README.*.md files (zero em dashes, no premature api.star-history.com chart, consistent Quick Start cd ~/.align-app / npm run quickstart / align CLI commands).
// 5. Verifies every translation's Quick Start runs exactly the commands README.md does, and that no user document shows an `align ask` form the CLI does not take.
// 6. Verifies the commands in the READMEs and guides that people paste from hold no comment, so they work as they stand.
// Usage: node scripts/check-docs.mjs [repository root]

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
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

// Fenced code blocks and inline code spans become spaces; newlines stay, for line numbers.
const stripFences = (md) => md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, (m) => m.replace(/[^\n]/g, " "));
const stripCode = (md) => stripFences(md).replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));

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
  "packages/align-connect/README.md",
]
  .map((f) => path.join(ROOT, f))
  .filter((f) => existsSync(f));

const specFiles = walkMarkdown(path.join(ROOT, "specs"));
const activeDocFiles = [...rootDocs, ...["docs", "design"].flatMap((dir) => walkMarkdown(path.join(ROOT, dir), { skipDirs: ACTIVE_SKIP_DIRS })), ...specFiles];
const allDocFiles = [...rootDocs, ...walkMarkdown(path.join(ROOT, "docs")), ...specFiles];

// 1. Check relative markdown links, HTML src/srcset/href paths and their #anchors in active docs
const LINK_RE = /!?\[[^\]]*\]\(([^)]+)\)/g;
const HTML_ATTR_RE = /\b(?:src|srcset|href)=["']([^"']+)["']/g;
let linkCount = 0;
let anchorCount = 0;

const anchorsByFile = new Map();
/** The ids a page has on GitHub: one per heading, and the `<a id>` and `<a name>` its author wrote. */
function anchorsOf(file) {
  const known = anchorsByFile.get(file);
  if (known) return known;
  const ids = new Set();
  const times = new Map();
  const text = stripFences(readFileSync(file, "utf8"));
  for (const [, heading] of text.matchAll(/^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm)) {
    // Not trimmed: `### [ ] AREA-001: Name` is `--area-001-name`, both spaces around the brackets included.
    const id = heading
      .replace(/<[^>]+>|!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, "")
      .replaceAll(" ", "-");
    const n = times.get(id) ?? 0;
    times.set(id, n + 1);
    ids.add(n ? `${id}-${n}` : id);
  }
  for (const [, id] of text.matchAll(/<a\s[^>]*\b(?:id|name)=["']([^"']+)["']/g)) ids.add(id);
  anchorsByFile.set(file, ids);
  return ids;
}

function checkRelativeTarget(file, relFile, raw, index, target) {
  if (!target || target.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return;
  const [pathPart, anchor] = target.split("#");
  const cleanPath = decodeURIComponent(pathPart.split("?")[0]);
  if (cleanPath) linkCount++;
  const resolved = cleanPath ? path.resolve(path.dirname(file), cleanPath) : file;
  if (!existsSync(resolved) || (!statSync(resolved).isFile() && !statSync(resolved).isDirectory())) {
    const line = lineNumberAt(raw, index);
    failures.push(`${relFile}:${line}: broken relative link -> ${target}`);
    return;
  }
  if (!anchor || !resolved.endsWith(".md")) return;
  anchorCount++;
  if (!anchorsOf(resolved).has(decodeURIComponent(anchor))) {
    failures.push(`${relFile}:${lineNumberAt(raw, index)}: no heading or <a id> for this anchor -> ${target}`);
  }
}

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
    checkRelativeTarget(file, relFile, raw, match.index, target);
  }
  while ((match = HTML_ATTR_RE.exec(clean)) !== null) {
    const rawAttr = match[1].trim();
    // srcset can contain comma-separated "url descriptor" entries
    for (const part of rawAttr.split(",")) {
      const target = part.trim().split(/\s+/)[0];
      checkRelativeTarget(file, relFile, raw, match.index, target);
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

// 3. Check README drift and hygiene across README.md and all docs/i18n/README.*.md
const i18nDir = path.join(ROOT, "docs", "i18n");
const i18nReadmes = existsSync(i18nDir)
  ? readdirSync(i18nDir)
      .filter((name) => /^README\..+\.md$/.test(name))
      .sort()
      .map((name) => path.join(i18nDir, name))
  : [];
const readmeFiles = [path.join(ROOT, "README.md"), ...i18nReadmes].filter((f) => existsSync(f));

const EM_DASH_RE = /\u2014/g;
const STAR_HISTORY_RE = /api\.star-history\.com/g;
const STALE_DIST_CLI_RE = /\bnode\s+dist\/cli\.js\b/g;

for (const file of readmeFiles) {
  const raw = readFileSync(file, "utf8");
  const relFile = path.relative(ROOT, file);

  let match;
  while ((match = EM_DASH_RE.exec(raw)) !== null) {
    const line = lineNumberAt(raw, match.index);
    failures.push(`${relFile}:${line}: contains forbidden em dash (U+2014)`);
  }

  while ((match = STAR_HISTORY_RE.exec(raw)) !== null) {
    const line = lineNumberAt(raw, match.index);
    failures.push(`${relFile}:${line}: contains premature api.star-history.com chart embed`);
  }

  while ((match = STALE_DIST_CLI_RE.exec(raw)) !== null) {
    const line = lineNumberAt(raw, match.index);
    failures.push(`${relFile}:${line}: stale CLI invocation (${match[0]}); use installed \`align\` CLI after install.sh`);
  }

  if (!raw.includes("cd ~/.align-app")) {
    failures.push(`${relFile}: missing \`cd ~/.align-app\` in Quick Start`);
  }
  if (!raw.includes("npm run quickstart")) {
    failures.push(`${relFile}: missing \`npm run quickstart\` in Quick Start`);
  }
  if (!raw.includes("align login")) {
    failures.push(`${relFile}: missing \`align login\` command in Quick Start`);
  }
}

// 5. The commands in each translation's Quick Start are README.md's: same commands, same order. Comments may differ.
function quickStartCommands(md) {
  // The section ends at the next heading, the next section's anchor or a rule, whichever comes first.
  const section = /^(?:## Quick Start|<a id="quick-start"><\/a>\n## .*)$([\s\S]*?)(?=^(?:## |<a id="|---$)|(?![\s\S]))/m.exec(md)?.[1] ?? "";
  return [...section.matchAll(/^```sh\n([\s\S]*?)^```$/gm)]
    .flatMap((block) => block[1].split("\n"))
    .map((line) => line.replace(/(?:^|\s+)#.*$/, "").trim())
    .filter(Boolean);
}
const [englishReadme, ...translations] = readmeFiles;
const wanted = quickStartCommands(readFileSync(englishReadme, "utf8"));
for (const need of ["scripts/install.sh | bash", "--app-only", "align login", "align install", "align share --dir"]) {
  if (!wanted.some((command) => command.includes(need))) failures.push(`README.md: Quick Start has no \`${need}\` command`);
}
for (const file of translations) {
  const got = quickStartCommands(readFileSync(file, "utf8"));
  const at = wanted.findIndex((command, i) => command !== got[i]);
  if (at !== -1 || got.length !== wanted.length) {
    const i = at === -1 ? wanted.length : at;
    failures.push(`${path.relative(ROOT, file)}: Quick Start command ${i + 1} is \`${got[i] ?? "missing"}\`, README.md has \`${wanted[i] ?? "none"}\``);
  }
}
// 6. What people paste holds no comment. zsh, a Mac's shell, passes one after a command on as arguments, so
// `npm run quickstart # starts Align` stops with "unknown option: #", and runs one on its own line as a command,
// `command not found: #`.
const PASTED = ["README.md", "CONTRIBUTING.md", "docs/user/getting-started.md", "docs/HOSTING.md", "docs/OPERATIONS.md", "packages/align-agent/README.md"];
for (const file of PASTED.map((f) => path.join(ROOT, f)).filter((f) => existsSync(f))) {
  const raw = readFileSync(file, "utf8");
  for (const block of raw.matchAll(/^([ \t]*```sh\n)([\s\S]*?)^[ \t]*```$/gm)) {
    for (const line of block[2].matchAll(/^(?:.*\S)?[ \t]*(?<=^|[ \t])#.*$/gm)) {
      failures.push(`${path.relative(ROOT, file)}:${lineNumberAt(raw, block.index + block[1].length + line.index)}: \`${line[0].trim()}\` holds a comment; say it beside the block`);
    }
  }
}
// `align ask <email> [--files <path>...] <summary>`: a folder or prompt after the email would be read as the summary.
for (const file of activeDocFiles.filter((f) => !specFiles.includes(f))) {
  const raw = readFileSync(file, "utf8");
  for (const match of raw.matchAll(/align ask <email> <(?:cwd|dir|prompt)>/g)) {
    failures.push(`${path.relative(ROOT, file)}:${lineNumberAt(raw, match.index)}: \`${match[0]}\` is not a form the CLI takes; see \`align ask --help\``);
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL  ${f}`);
  console.error(`check-docs: ${failures.length} problem(s) found`);
  process.exit(1);
}

console.log(
  `check-docs: ok (${activeDocFiles.length} active docs, ${linkCount} relative links, ${anchorCount} anchors, ${allDocFiles.length} files scanned for path leaks, ${readmeFiles.length} READMEs verified for drift and hygiene)`
);
