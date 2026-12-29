// Decides whether an artifact, run in its real engine, means the same as the approved rule set.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { compile, FILE } from "./compile.mjs";
import { reference } from "./reference.mjs";
import { parseRuleSet } from "./model.mjs";
import { runAll } from "./engines.mjs";
import { answer, moreCases, same, standardCases } from "./verdict.mjs";

export { answer, same, standardCases };

// items: [{id, ruleSet, engine, text, path?}]. path, when given, is the artifact on disk, beside its companion files.
// Where the solvers are installed (see README.md), an artifact that passes every request but has a changed text is also
// compared rule by rule with `prove`, whose counterexamples are confirmed in the real engine before they count.
export async function checkMany(items, { seed = 1, depth = 3, limit = 40, prove = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polc-check-"));
  const sets = new Map();
  try {
    const perEngine = new Map();
    for (const [i, it] of items.entries()) {
      let s = sets.get(it.ruleSet);
      if (!s) {
        const c = compile(it.ruleSet);
        const ref = reference(c.model);
        const fresh = join(dir, `fresh${sets.size}`);
        mkdirSync(fresh);
        for (const [f, t] of Object.entries(c.files)) writeFileSync(join(fresh, f), t);
        const std = standardCases(c.model, seed).map((x) => ({ ...x, text: x.text ?? JSON.stringify(x.q), want: answer(ref, x.q) }));
        s = { c, ref, fresh, std };
        sets.set(it.ruleSet, s);
      }
      let path = it.path;
      if (!path) {
        mkdirSync(join(dir, `a${i}`));
        path = join(dir, `a${i}`, FILE[it.engine]);
        writeFileSync(path, it.text);
      }
      if (!perEngine.has(it.engine)) perEngine.set(it.engine, []);
      perEngine.get(it.engine).push({ i, path, s });
    }
    const out = Array(items.length);
    // First the requests that every artifact gets. Only one that passes them all gets the many more that are aimed at
    // the places where its text differs.
    const ask = async (engine, wanted) => {
      const list = wanted.map((w) => ({ ...w, task: { artifact: w.path, fallback: w.s.fresh, cases: w.cases.map((x) => x.text) } }));
      const got = await runAll(engine, list.map((l) => l.task));
      got.forEach((g, k) => {
        const { i, cases } = list[k];
        if (g.loadError) return (out[i] = { id: items[i].id, verdict: "mismatch", rules: [], cases: 0, error: g.loadError });
        const rules = new Set();
        let example = null;
        let count = 0;
        let unauthorised = 0;
        cases.forEach((c, n) => {
          if (same(g[n], c.want)) return;
          count++;
          if (g[n]?.result?.decision === "permit" && c.want.result.decision !== "permit") unauthorised++;
          const f = g[n]?.fired;
          for (const e of ["permit", "forbid"]) {
            const [x, y] = [new Set(f?.[e] ?? []), new Set(c.want.fired[e])];
            for (const r of x) if (!y.has(r)) rules.add(r);
            for (const r of y) if (!x.has(r)) rules.add(r);
          }
          if (!example || c.text.length < example.request.length) example = { request: c.text, want: c.want, got: g[n] };
        });
        out[i] = { id: items[i].id, verdict: count ? "mismatch" : "match", rules: [...rules].sort(), cases: cases.length + (out[i]?.cases ?? 0), differ: count, unauthorised, example };
      });
    };
    for (const [engine, list] of perEngine) {
      await ask(engine, list.map((l) => ({ ...l, cases: l.s.std })));
      // A few at a time, because each brings many thousands of requests of its own.
      const passed = list.filter((l) => out[l.i].verdict === "match");
      for (let k = 0; k < passed.length; k += 4) {
        const next = [];
        for (const l of passed.slice(k, k + 4)) {
          const more = moreCases(l.s.c.model, engine, l.s.c.files[FILE[engine]], items[l.i].text, { seed, depth, limit, beside: beside(engine, l.s.c, items[l.i]) });
          if (more.length) next.push({ ...l, cases: more.map((x) => ({ rule: x.rule, text: x.text ?? JSON.stringify(x.q), want: answer(l.s.ref, x.q) })) });
        }
        if (next.length) await ask(engine, next);
      }
    }
    // The requests cannot show every change of the Cedar schema, because a host may use it to check requests or not. So its
    // declarations are compared, whatever their order and spelling.
    for (const [i, it] of items.entries()) {
      if (it.engine !== "cedar" || out[i].verdict !== "match") continue;
      const pair = beside("cedar", sets.get(it.ruleSet).c, it).find(([a, b]) => a !== b && a.includes("entity Subject"));
      if (pair && schemaMeaning(pair[0]) !== schemaMeaning(pair[1])) out[i] = { ...out[i], verdict: "mismatch", error: "the Cedar schema declares something else" };
    }
    const changed = prove ? out.flatMap((v, i) => (v.verdict === "match" && items[i].text !== sets.get(items[i].ruleSet).c.files[FILE[items[i].engine]] ? [i] : [])) : [];
    if (changed.length && haveSolvers()) await deeper(changed, items, out);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const { schemaToJsonWithResolvedTypes } = createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs");
function schemaMeaning(text) {
  const r = schemaToJsonWithResolvedTypes(text);
  if (r.type !== "success") return `cannot be read: ${JSON.stringify(r.errors)}`;
  // Named types are written out in place. A name the schema gives itself wins over a built-in one.
  const common = r.json[""]?.commonTypes ?? {};
  const plain = (v, inside = []) => {
    if (Array.isArray(v)) return v.map((x) => JSON.stringify(plain(x, inside))).sort();
    if (!v || typeof v !== "object") return v;
    if (typeof v.type === "string") {
      const name = v.type === "EntityOrCommon" ? v.name : v.type;
      if (Object.hasOwn(common, name) && !inside.includes(name)) {
        const { type, name: _, ...rest } = v;
        return plain({ ...common[name], ...rest }, [...inside, name]);
      }
      if (name !== v.type || name.startsWith("__cedar::")) return plain({ ...v, type: name.replace("__cedar::", ""), name: undefined }, inside);
    }
    const empty = (x) => x?.type === "Record" && !Object.keys(x.attributes ?? {}).length;
    return Object.fromEntries(Object.entries(v)
      .filter(([k, x]) => x !== undefined && k !== "commonTypes" && k !== "annotations" && !(k === "required" && x === true) && !((k === "shape" || k === "context") && empty(x)))
      .sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, plain(x, inside)]));
  };
  return JSON.stringify(plain(r.json));
}
// The files Cedar needs beside its policies, when the artifact's own folder has them.
const beside = (engine, c, it) =>
  engine !== "cedar" || !it.path ? [] : ["cedar.adapter.mjs", "policy.cedarschema"].map((f) => join(dirname(it.path), f)).filter(existsSync).map((p) => [c.files[basename(p)], readFileSync(p, "utf8")]);
export const readRules = (file) => parseRuleSet(readFileSync(file, "utf8"));

let solvers;
const haveSolvers = () => (solvers ??= spawnSync("python3", ["-I", "-c", "import z3"]).status === 0);

async function deeper(todo, items, out) {
  const { prove } = await import("./prove/cli.mjs");
  const queue = [...todo];
  const work = async () => {
    for (let i; (i = queue.shift()) !== undefined; ) {
      const { ruleSet, engine, text, path } = items[i];
      const p = await prove(ruleSet, engine, { ...(path ? { artifact: path } : { text }), workers: 1, cvc5: false, search: false, seconds: 60 + ruleSet.rules.length / 10 });
      out[i].proof = p.verdict;
      if (p.verdict !== "different") continue;
      const d = p.different[0];
      out[i] = { ...out[i], verdict: "mismatch", rules: [...new Set(p.different.map((x) => x.rule).filter(Boolean))].sort(), ...(d.request ? { example: { request: JSON.stringify(d.request), want: d.want, got: d.got } } : { error: d.why }) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), queue.length) }, work));
}
