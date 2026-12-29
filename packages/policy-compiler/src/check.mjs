// Decides whether an artifact, run in its real engine, means the same as the approved rule set.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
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
        const std = standardCases(c.model, seed).map((x) => ({ ...x, text: JSON.stringify(x.q), want: answer(ref, x.q) }));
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
      const next = [];
      for (const l of list) {
        if (out[l.i].verdict !== "match") continue;
        const more = moreCases(l.s.c.model, engine, l.s.c.files[FILE[engine]], items[l.i].text, { seed, depth, limit });
        if (more.length) next.push({ ...l, cases: more.map((x) => ({ ...x, text: JSON.stringify(x.q), want: answer(l.s.ref, x.q) })) });
      }
      if (next.length) await ask(engine, next);
    }
    const changed = prove ? out.flatMap((v, i) => (v.verdict === "match" && items[i].text !== sets.get(items[i].ruleSet).c.files[FILE[items[i].engine]] ? [i] : [])) : [];
    if (changed.length && haveSolvers()) await deeper(changed, items, out);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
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
