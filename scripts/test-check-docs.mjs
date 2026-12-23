#!/usr/bin/env node
// scripts/check-docs.mjs on a small repository of documents: links and anchors that work pass, and each kind of dead
// one is reported with its line. The ids are the ones GitHub gives such headings. No server.
// Usage: node scripts/test-check-docs.mjs
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-docs.mjs");
const root = mkdtempSync(path.join(tmpdir(), "align-check-docs-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${String(detail).slice(0, 600)}`}`);
}
const put = (file, text) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const run = () => {
  const r = spawnSync(process.execPath, [CHECK, root], { encoding: "utf8" });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
};

put(
  "README.md",
  `# Align

## Quick Start

\`\`\`sh
curl https://example.test/scripts/install.sh | bash
curl https://example.test/scripts/install.sh | bash -s -- --app-only
cd ~/.align-app
npm run quickstart
align login
align install
align share --dir
\`\`\`
`,
);
put("docs/user/getting-started.md", "# Getting started\n\n```sh\nalign goals\n```\n");
put(
  "docs/plan.md",
  `# The plan

### [ ] AREA-001: Keep \`names\` & paths / files

### [x] AREA-002: Closed (retired)

<a id="old-name"></a>

## See [the guide](guide.md)

## Same name
## Same name

## Быстрый старт

\`\`\`sh
# not a heading
\`\`\`
`,
);
const good = [
  "[top](#guide)",
  "[file](plan.md)",
  "[file](plan.md#the-plan)",
  "[open item](plan.md#--area-001-keep-names--paths--files)",
  "[closed item](plan.md#x-area-002-closed-retired)",
  "[id in HTML](plan.md#old-name)",
  "[link in a heading](plan.md#see-the-guide)",
  "[second one](plan.md#same-name-1)",
  "[another alphabet](plan.md#быстрый-старт)",
  `[percent-encoded](plan.md#${encodeURIComponent("быстрый-старт")})`,
  '<a href="plan.md#same-name">HTML</a>',
  "[a line of code](../code.mjs#L1)",
  "`[only an example](plan.md#nowhere)`",
];
put("code.mjs", "export {};\n");
put("docs/guide.md", `# Guide\n\n${good.join("\n\n")}\n`);
const first = run();
check("links and anchors that lead somewhere pass", first.ok && first.out.includes("check-docs: ok"), first.out);

for (const [what, link] of [
  ["an anchor in another file", "[open item](plan.md#area-001-keep-names--paths--files)"],
  ["an anchor in the same file", "[gone](#gone)"],
  ["an anchor in an HTML link", '<a href="plan.md#gone">HTML</a>'],
  ["a heading that is only a comment in a code block", "[comment](plan.md#not-a-heading)"],
  ["a third heading of a name used twice", "[third](plan.md#same-name-2)"],
  ["a file that an HTML link names", '<a href="gone.md">HTML</a>'],
]) {
  put("docs/guide.md", `# Guide\n\n${good[0]}\n\n${link}\n`);
  const r = run();
  check(`${what} that leads nowhere is reported with its line`, !r.ok && r.out.includes("FAIL  docs/guide.md:5: ") && r.out.includes("check-docs: 1 problem(s) found"), r.out);
}

put("docs/guide.md", `# Guide\n\n${good[0]}\n`);
put("docs/user/getting-started.md", "# Getting started\n\n```sh\nalign goals   # your goals\n# or\nalign goals#1\n```\n");
put("docs/HOSTING.md", "# Hosting\n\n1. Look.\n\n   ```sh\n   fly status   # is it up\n   ```\n");
const commented = run();
check("a comment in a block that people paste is reported with its line, after a command, on its own or inside a step", !commented.ok && commented.out.includes("FAIL  docs/user/getting-started.md:4: ") && commented.out.includes("FAIL  docs/user/getting-started.md:5: ") && commented.out.includes("FAIL  docs/HOSTING.md:6: ") && commented.out.includes("check-docs: 3 problem(s) found"), commented.out);

console.log(`test-check-docs: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
