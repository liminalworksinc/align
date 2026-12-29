// Runs public conformance suites through import, compile and the five engines, and compares with the suite's own answers.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, ENGINES, FILE } from "../compile.mjs";
import { RuleSetError } from "../model.mjs";
import { reference } from "../reference.mjs";
import { runAll } from "../engines.mjs";

// units: [{id, ruleSet, cases: [request]}]. Gives, per unit, {error} or a list with one entry a case:
// {reference: RESULT, engines: {cedar: RESULT, ...}}. Many units go to each engine at once.
export async function runUnits(units, { workers = 2, group = 400, engines = ENGINES, progress = () => {} } = {}) {
  const out = [];
  for (let at = 0; at < units.length; at += group) {
    const some = units.slice(at, at + group);
    const dir = mkdtempSync(join(tmpdir(), "polc-conform-"));
    try {
      const tasks = [];
      const results = some.map((u, i) => {
        try {
          const c = compile(u.ruleSet);
          const ref = reference(c.model);
          const d = join(dir, `${i}`);
          mkdirSync(d);
          for (const [n, text] of Object.entries(c.files)) writeFileSync(join(d, n), text);
          tasks.push({ i, d, cases: u.cases.map((q) => JSON.stringify(q)) });
          return u.cases.map((q) => ({ reference: ref.evaluate(q), engines: {} }));
        } catch (e) {
          if (!(e instanceof RuleSetError)) throw e;
          return { error: `the compiler rejects the imported rule set: ${e.message}` };
        }
      });
      for (const e of engines) {
        const got = await runAll(e, tasks.map((t) => ({ artifact: join(t.d, FILE[e]), fallback: t.d, cases: t.cases })), { workers });
        for (const [k, t] of tasks.entries())
          for (const [j, r] of results[t.i].entries()) r.engines[e] = got[k].loadError ? { error: got[k].loadError } : got[k][j]?.error ? { error: got[k][j].error } : got[k][j].result;
      }
      out.push(...results);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    progress(Math.min(at + group, units.length), units.length);
  }
  return out;
}
export const sameResult = (a, b) => a.decision === b.decision && a.status === b.status && JSON.stringify(a.reasons) === JSON.stringify(b.reasons);
export const show = (r) => (r.error ? "error" : r.status === "malformed" ? "malformed" : r.decision);

const count = (list, key) => {
  const m = new Map();
  for (const x of list) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));
};
export async function conform(o) {
  if (o["policies-only"]) return (await import("./corpus.mjs")).corpus(o);
  const xacml = o.from === "xacml";
  const suite = xacml ? await import("./conform-xacml.mjs") : await import("./conform-cedar.mjs");
  const { units, refused } = xacml ? suite.xacmlTests(o.suite, { obligations: o.obligations }) : suite.cedarTests(o.suite);
  const live = units.filter((u) => u.cases.length);
  const results = await runUnits(live, { workers: Number(o.workers ?? 2), progress: (n, all) => process.stderr.write(`${n} of ${all} policies\n`) });
  const rows = [...refused];
  let permits = 0;
  let strict = 0;
  for (const [i, u] of live.entries()) {
    if (results[i].error) {
      for (const t of u.tests) rows.push({ id: t.id, outcome: "refused", reason: results[i].error });
      continue;
    }
    for (const [j, t] of u.tests.entries()) {
      const r = results[i][j];
      const engines = Object.fromEntries(ENGINES.map((e) => [e, show(r.engines[e])]));
      const same = ENGINES.every((e) => engines[e] === t.expect.decision && sameResult(r.engines[e], r.reference));
      if (t.expect.decision === "deny" && ENGINES.some((e) => engines[e] === "permit")) permits++;
      const exact = xacml ? suite.sameAnswer(r.reference, t.expect.answer) : JSON.stringify(u.reasons(r.reference.reasons)) === JSON.stringify([...t.expect.reasons].sort());
      if (same && exact) strict++;
      rows.push({ id: t.id, outcome: same ? "agree" : "disagree", ...(same ? (exact ? {} : { reason: "the decision agrees; the reasons differ" }) : { reason: `the suite says ${t.expect.answer ?? t.expect.decision}` }), engines });
    }
  }
  const of = (x) => rows.filter((r) => r.outcome === x);
  const totals = {
    tests: rows.length, agree: of("agree").length, disagree: of("disagree").length, refused: of("refused").length, unauthorisedPermits: permits,
    agreeWithReasons: strict,
    policies: live.length, policiesWithNoAttributeLeft: live.filter((u) => u.constant).length, policiesWithPreparedValues: live.filter((u) => u.prepared).length,
    refusedReasons: count(of("refused"), (r) => r.reason),
  };
  const text = [...rows, { totals }].map((r) => `${JSON.stringify(r)}\n`).join("");
  await new Promise((r) => process.stdout.write(text, r));
  return totals.disagree || permits ? 2 : 0;
}
