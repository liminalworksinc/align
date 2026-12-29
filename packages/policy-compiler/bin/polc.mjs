#!/usr/bin/env node
// Command line for the policy compiler. See SPEC.md sections 9 and 10.
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compile, ENGINES, FILE } from "../src/compile.mjs";
import { RuleSetError } from "../src/model.mjs";
import { runAll } from "../src/engines.mjs";
import { checkMany, readRules } from "../src/check.mjs";

const USAGE = `Usage:
  polc compile RULES.json --out DIR
  polc run --rules RULES.json --engine ENGINE [--artifact FILE] --cases CASES.ndjson [--fired]
  polc check --rules RULES.json --engine ENGINE [--artifact FILE] [--verbose]
  polc check-batch LIST.ndjson
Engines: ${ENGINES.join(", ")}`;

// Larger parts of the tool live in their own folder and take their own arguments: src/AREA/cli.mjs exports run(args).
const AREAS = { import: "import", conform: "import", analyze: "analyze", prove: "prove", bundle: "bundle", scg: "scg" };
if (Object.hasOwn(AREAS, process.argv[2] ?? "")) {
  const { run } = await import(`../src/${AREAS[process.argv[2]]}/cli.mjs`);
  process.exit((await run(process.argv.slice(2))) ?? 0);
}

const { values: o, positionals: [cmd, file] } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, rules: { type: "string" }, engine: { type: "string" }, artifact: { type: "string" }, cases: { type: "string" }, fired: { type: "boolean" }, verbose: { type: "boolean" } },
});
const stop = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};
const engine = () => (ENGINES.includes(o.engine) ? o.engine : stop(`--engine must be one of ${ENGINES.join(", ")}`));
const lines = (f) => readFileSync(f, "utf8").split("\n").filter(Boolean);
const print = (text) => new Promise((r) => process.stdout.write(text, r));

try {
  if (cmd === "compile" && file && o.out) {
    const { files } = compile(readRules(file));
    mkdirSync(o.out, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(o.out, name), text);
  } else if (cmd === "run" && o.rules && o.cases) {
    const e = engine();
    const dir = mkdtempSync(join(tmpdir(), "polc-run-"));
    try {
      for (const [name, text] of Object.entries(compile(readRules(o.rules)).files)) writeFileSync(join(dir, name), text);
      const isJson = (l) => {
        try {
          JSON.parse(l);
          return true;
        } catch {
          return false;
        }
      };
      const all = lines(o.cases);
      const asked = all.filter(isJson);
      const [got] = await runAll(e, [{ artifact: o.artifact ?? join(dir, FILE[e]), fallback: dir, cases: asked }]);
      if (got.loadError) stop(got.loadError, 3);
      const broken = { result: { decision: "deny", status: "malformed", reasons: [] }, fired: { permit: [], forbid: [], status: "malformed" } };
      const tidy = ({ result: x, fired: f }) => ({ result: { decision: x.decision, status: x.status, reasons: x.reasons }, fired: { permit: f.permit, forbid: f.forbid, status: f.status } });
      let at = 0;
      const out = all.map((l) => (isJson(l) ? got[at++] : broken));
      await print(out.map((g) => `${JSON.stringify(g.error ? { error: g.error } : o.fired ? tidy(g) : tidy(g).result)}\n`).join(""));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (cmd === "check" && o.rules) {
    const e = engine();
    const ruleSet = readRules(o.rules);
    const text = o.artifact ? readFileSync(o.artifact, "utf8") : compile(ruleSet).files[FILE[e]];
    const [v] = await checkMany([{ id: "1", ruleSet, engine: e, text, path: o.artifact }]);
    await print(`${JSON.stringify(o.verbose ? v : { verdict: v.verdict, rules: v.rules })}\n`);
    process.exitCode = v.verdict === "match" ? 0 : 2;
  } else if (cmd === "check-batch" && file) {
    const sets = new Map();
    const items = lines(file).map((l) => {
      const j = JSON.parse(l);
      if (!sets.has(j.rules)) sets.set(j.rules, readRules(j.rules));
      return { id: j.id, ruleSet: sets.get(j.rules), engine: j.engine, text: readFileSync(j.artifact, "utf8"), path: j.artifact };
    });
    // In groups, so that a long list never holds every case in memory at once.
    for (let i = 0; i < items.length; i += 100) for (const v of await checkMany(items.slice(i, i + 100))) await print(`${JSON.stringify({ id: v.id, verdict: v.verdict })}\n`);
  } else stop(USAGE);
} catch (e) {
  if (e instanceof SyntaxError) stop(`rejected: not JSON: ${e.message}`, 4);
  if (e instanceof RuleSetError) stop(`rejected: ${e.message}`, 4);
  throw e;
}
