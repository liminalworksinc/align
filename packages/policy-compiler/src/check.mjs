// Decides whether an artifact, run in its real engine, means the same as the approved rule set.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, FILE } from "./compile.mjs";
import { reference } from "./reference.mjs";
import { parseRuleSet } from "./model.mjs";
import { runAll } from "./engines.mjs";
import { answer, moreCases, same, standardCases } from "./verdict.mjs";

export { answer, same, standardCases };

// items: [{id, ruleSet, engine, text, path?}]. path, when given, is the artifact on disk, beside its companion files.
export async function checkMany(items, { seed = 1, depth = 3, limit = 40 } = {}) {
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
      let more = moreCases(s.c.model, it.engine, s.c.files[FILE[it.engine]], it.text, { seed, depth, limit });
      more = more.map((x) => ({ ...x, text: JSON.stringify(x.q), want: answer(s.ref, x.q) }));
      let path = it.path;
      if (!path) {
        mkdirSync(join(dir, `a${i}`));
        path = join(dir, `a${i}`, FILE[it.engine]);
        writeFileSync(path, it.text);
      }
      const cases = [...s.std, ...more];
      if (!perEngine.has(it.engine)) perEngine.set(it.engine, []);
      perEngine.get(it.engine).push({ i, cases, task: { artifact: path, fallback: s.fresh, cases: cases.map((x) => x.text) } });
    }
    const out = Array(items.length);
    for (const [engine, list] of perEngine) {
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
        out[i] = { id: items[i].id, verdict: count ? "mismatch" : "match", rules: [...rules].sort(), cases: cases.length, differ: count, unauthorised, example };
      });
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export const readRules = (file) => parseRuleSet(readFileSync(file, "utf8"));
