// Reads an artifact with a parser that the compiler does not use, and writes the tree the prover needs.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";

const refuse = (what) => Object.assign(new Error(what), { unread: true });
const bare = (key, v) => (key === "start" || key === "end" ? undefined : typeof v === "bigint" ? `${v}` : v);
const jsTree = (text) => {
  try {
    return parse(text, { ecmaVersion: 2024, sourceType: "module" });
  } catch (e) {
    throw refuse(`acorn: ${e.message}`);
  }
};
// The fixed lines around a derived sum, written here on their own and compared as trees.
function shapes() {
  const [f] = jsTree("function read(q) { for (const h of q.history); if (total > BigInt(MAX) || total < -BigInt(MAX)) return null; a.x = Number(total); }").body;
  const [loop, check, last] = f.body.body;
  return { loop: { ...loop, body: null }, check, number: last.expression.right };
}

const CACHE = fileURLToPath(new URL("../../.cache", import.meta.url));
function regoTree(path) {
  const from = fileURLToPath(new URL("rego", import.meta.url));
  const digest = createHash("sha256");
  for (const f of ["main.go", "go.mod", "go.sum"]) digest.update(readFileSync(join(from, f)));
  const tool = join(CACHE, `rego-tree-${digest.digest("hex").slice(0, 12)}`);
  if (!existsSync(tool)) {
    mkdirSync(CACHE, { recursive: true });
    const part = `${tool}.${process.pid}`;
    const r = spawnSync("go", ["build", "-o", part, "."], { cwd: from, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`cannot build the Rego reader: ${r.stderr || r.error}`);
    renameSync(part, tool);
  }
  const r = spawnSync(tool, [path], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw refuse(`OPA parser: ${r.stderr.slice(0, 300)}`);
  return r.stdout;
}

const cedar = createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs");
function cedarTrees(text, path, dir) {
  const good = (a) => (a.type === "success" ? a : (() => { throw refuse(`Cedar parser: ${JSON.stringify(a.errors).slice(0, 300)}`); })());
  // As the check does: the files beside the policies, else those of a fresh compile.
  const near = (f) => readFileSync(existsSync(join(dirname(path), f)) ? join(dirname(path), f) : join(dir, f), "utf8");
  const parts = good(cedar.policySetTextToParts(text));
  if (parts.policy_templates.length) throw refuse("policy templates");
  return JSON.stringify({
    policies: parts.policies.map((p) => ({ annotations: {}, ...good(cedar.policyToJson(p)).json })),
    schema: good(cedar.schemaToJson(near("policy.cedarschema"))).json, adapter: jsTree(near("cedar.adapter.mjs")), shapes: shapes(),
  }, bare);
}

export function prepare(engine, path, dir, name) {
  if (engine === "python" || engine === "sql") return path;
  const out = join(dir, `${name}.tree.json`);
  const text = readFileSync(path, "utf8");
  if (engine === "js") writeFileSync(out, JSON.stringify({ tree: jsTree(text), shapes: shapes() }, bare));
  else if (engine === "rego") writeFileSync(out, regoTree(path));
  else if (engine === "cedar") writeFileSync(out, cedarTrees(text, path, dir));
  else throw refuse(engine);
  return out;
}
