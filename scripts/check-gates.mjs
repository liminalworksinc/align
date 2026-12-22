#!/usr/bin/env node
// Every test script runs in both gates: scripts/test-all.sh (local) and .github/workflows/app-tests.yml (CI). A script
// named in neither tests nothing, and one named in only one of them lets the two disagree about what "green" means.
// Comment lines do not count as running a script.
// Usage: node scripts/check-gates.mjs [repository root]

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const GATES = ["scripts/test-all.sh", ".github/workflows/app-tests.yml"];
const RUNNER = "test-all.sh"; // the local gate itself

const commands = (file) =>
  readFileSync(path.join(ROOT, file), "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
// `node ... scripts/x.mjs` or `bash scripts/x.sh`: a syntax check (`node --check`, `bash -n`) does not run it.
const runs = (text, name) =>
  text.split("\n").some((line) => line.includes(`scripts/${name}`) && /\b(?:node|bash)\b/.test(line) && !/--check|bash -n/.test(line));

const scripts = readdirSync(path.join(ROOT, "scripts"))
  .filter((name) => /^test-.+\.(?:mjs|sh)$/.test(name) && name !== RUNNER)
  .sort();
const gates = GATES.map((file) => ({ file, text: commands(file) }));

const failures = [];
for (const name of scripts)
  for (const gate of gates) if (!runs(gate.text, name)) failures.push(`scripts/${name} does not run in ${gate.file}`);

if (failures.length) {
  for (const f of failures) console.error(`FAIL  ${f}`);
  console.error(`check-gates: ${failures.length} problem(s) found`);
  process.exit(1);
}
console.log(`check-gates: ok (${scripts.length} test scripts run in both ${GATES.join(" and ")})`);
