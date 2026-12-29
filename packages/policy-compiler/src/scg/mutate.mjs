// Makes small changes to guide.mjs, marking.mjs and gate.mjs, one at a time, and asks `polc scg check` about each. The
// changes that pass are printed, for a person to say whether they are harmless or a hole in the check.
//   node --expose-internals src/scg/mutate.mjs --seed N --count N [--file gate] [--list] [--audit]
// With --audit it asks `polc scg audit` instead, on the files each changed gate leaves behind.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { audit, clean, openStores } from "./audit.mjs";
import { checkModules, layOut } from "./check.mjs";
import { STORES, drive, rng, syntheticGuide } from "./sim.mjs";

const acorn = createRequire(import.meta.url)("internal/deps/acorn/acorn/dist/acorn");
const SWAP = { "===": "!==", "!==": "===", "<": "<=", "<=": "<", ">": ">=", ">=": ">", "+": "-", "-": "+", "*": "/", "/": "*" };
const CALLS = { some: "every", every: "some", max: "min", min: "max", concat: "slice", toLowerCase: "toUpperCase", toUpperCase: "toLowerCase" };
const SQL = [["AND", "OR"], [" ORDER BY n", ""], ["DISTINCT ", ""], ["subject=?", "subject<>?"], ["max(n,excluded.n)", "excluded.n"], ["n=n+1", "n=n"], ["IMMEDIATE", "DEFERRED"], ["TRUNCATE", "WAL"], ["done IS NULL", "done IS NOT NULL"], ["held=1", "held=0"], ["COMMIT", "ROLLBACK"], ["ROLLBACK TO attempt; ", ""], ["SELECT DISTINCT", "SELECT"]];

export function mutants(file, text) {
  const out = [];
  const at = (n) => text.slice(n.start, n.end);
  const put = (n, by, what) => by !== at(n) && out.push({ file, start: n.start, end: n.end, by, what, line: text.slice(0, n.start).split("\n").length });
  const drop = (list, n, what) => {
    const i = list.indexOf(n);
    const [a, b] = i + 1 < list.length ? [n.start, list[i + 1].start] : i ? [list[i - 1].end, n.end] : [n.start, n.end];
    out.push({ file, start: a, end: b, by: "", what, line: text.slice(0, n.start).split("\n").length });
  };
  const walk = (n) => {
    if (!n || typeof n.type !== "string" || n.type === "ImportDeclaration") return;
    switch (n.type) {
      case "BinaryExpression":
        if (SWAP[n.operator]) put(n, `${at(n.left)} ${SWAP[n.operator]} ${at(n.right)}`, "operator");
        break;
      case "LogicalExpression":
        put(n, `(${at(n.left)})`, "left side only");
        put(n, `(${at(n.right)})`, "right side only");
        if (n.operator !== "??") put(n, `((${at(n.left)}) ${n.operator === "&&" ? "||" : "&&"} (${at(n.right)}))`, "and/or");
        break;
      case "UnaryExpression":
        if (n.operator === "!") put(n, `(${at(n.argument)})`, "no not");
        break;
      case "ConditionalExpression":
        put(n, `(${at(n.consequent)})`, "first branch");
        put(n, `(${at(n.alternate)})`, "second branch");
        break;
      case "IfStatement":
        put(n.test, "true", "always");
        put(n.test, "false", "never");
        break;
      case "Literal":
        if (typeof n.value === "number") put(n, String(n.value + 1), "one more"), put(n, String(Math.max(0, n.value - 1)), "one less");
        if (typeof n.value === "boolean") put(n, String(!n.value), "flip");
        break;
      case "TemplateLiteral":
      case "TemplateElement":
        break;
      case "ExpressionStatement":
        put(n, ";", "statement gone");
        break;
      case "ContinueStatement":
      case "BreakStatement":
        put(n, ";", "jump gone");
        break;
      case "ReturnStatement":
        if (n.argument) put(n, "return;", "returns nothing");
        break;
      case "ArrayExpression":
        for (const e of n.elements) if (e) drop(n.elements, e, "element gone");
        break;
      case "ObjectExpression":
        for (const p of n.properties) drop(n.properties, p, "property gone");
        break;
      case "CallExpression":
        if (n.callee.type === "MemberExpression" && !n.callee.computed) {
          const name = n.callee.property.name;
          if (CALLS[name]) put(n.callee.property, CALLS[name], "call");
          if (["sort", "filter", "trim", "normalize", "replace", "reverse", "slice", "flat"].includes(name)) put(n, at(n.callee.object), `${name} gone`);
        }
        break;
      case "ForOfStatement":
        put(n.right, "[]", "loop over nothing");
        break;
    }
    if ((n.type === "Literal" && typeof n.value === "string") || n.type === "TemplateLiteral") for (const [a, b] of SQL) {
      const t = at(n);
      if (/SELECT|INSERT|UPDATE|DELETE|PRAGMA|BEGIN|COMMIT|ROLLBACK/.test(t) && t.includes(a)) put(n, t.replace(a, b), "sql");
    }
    for (const [k, v] of Object.entries(n)) if (k !== "type") for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object") walk(c);
  };
  walk(acorn.parse(text, { ecmaVersion: "latest", sourceType: "module" }));
  const seen = new Set();
  return out.map((m) => ({ ...m, text: text.slice(0, m.start) + m.by + text.slice(m.end), was: text.slice(m.start, m.end) })).filter((m) => {
    if (m.text === text || seen.has(m.text)) return false;
    seen.add(m.text);
    try {
      acorn.parse(m.text, { ecmaVersion: "latest", sourceType: "module" });
      return true;
    } catch {
      return false;
    }
  });
}

// What the auditor makes of the files a changed gate leaves behind, without the list of what was sent in.
async function auditSees(f, path) {
  const dir = mkdtempSync(join(tmpdir(), "scg-mutate-"));
  try {
    layOut({ [f]: path }, dir);
    const load = (n) => import(pathToFileURL(join(dir, n)).href);
    const { loadGuides } = await load("guide.mjs");
    const { Gate } = await load("gate.mjs");
    for (let seed = 501; seed <= 506; seed++) {
      const guide = syntheticGuide(seed, { storeRules: seed % 2 });
      const at = join(dir, `s${seed}`);
      const gate = new Gate({ dir: at, guides: await loadGuides(guide), stores: STORES, sync: "NORMAL" });
      try {
        drive(gate, guide, { seed, count: 300 });
      } finally {
        gate.close();
      }
      const files = openStores(at, STORES);
      const a = audit(files, { guides: guide, stores: STORES });
      files.close();
      if (!clean(a)) return "seen";
    }
    return "clean";
  } catch {
    return "stopped";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith("mutate.mjs")) {
  const { values: o } = parseArgs({ options: { seed: { type: "string", default: "1" }, count: { type: "string", default: "60" }, file: { type: "string" }, list: { type: "boolean" }, audit: { type: "boolean" }, check: { type: "string", default: "1" }, from: { type: "string" }, only: { type: "string" } } });
  const files = o.file ? [o.file] : ["gate", "guide", "marking"];
  const r = rng(Number(o.seed));
  const dir = mkdtempSync(join(tmpdir(), "scg-mutate-"));
  const sum = {};
  try {
    for (const f of files) {
      const all = mutants(f, readFileSync(new URL(`${f}.mjs`, import.meta.url), "utf8"));
      const picked = o.only ? o.only.split(",").map(Number).map((i) => all[i]) : r.some(all.map((_, i) => i), Number(o.count)).map((i) => ({ ...all[i], n: i }));
      sum[f] = { possible: all.length, tried: 0, noticed: 0, passed: 0 };
      if (o.list) continue;
      for (const m of picked) {
        const path = join(dir, `${f}.mjs`);
        writeFileSync(path, m.text);
        if (o.audit) {
          const x = await auditSees(f, path);
          sum[f].tried++;
          sum[f][x] = (sum[f][x] ?? 0) + 1;
          continue;
        }
        const v = await checkModules({ [f]: path }, { seed: Number(o.check) });
        sum[f].tried++;
        sum[f][v.verdict === "match" ? "passed" : "noticed"]++;
        const cut = (s) => (s.length > 220 ? `${s.slice(0, 220)} ...` : s).replace(/\s+/g, " ");
        console.log(JSON.stringify({ file: f, n: m.n, line: m.line, verdict: v.verdict, what: m.what, was: cut(m.was), by: cut(m.by), ...(v.differences[0] ? { area: v.differences[0].area, how: v.differences[0].what.slice(0, 120) } : {}) }));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify(sum));
}
