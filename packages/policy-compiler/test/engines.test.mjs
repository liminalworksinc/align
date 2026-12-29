// Five real engines against the reference evaluator on made-up rule sets, and planted changes against the check.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answer, checkMany, same } from "../src/check.mjs";
import { compile, ENGINES, FILE } from "../src/compile.mjs";
import { runAll } from "../src/engines.mjs";
import { load } from "../src/model.mjs";
import { reference } from "../src/reference.mjs";
import { AWKWARD } from "./awkward.mjs";
import { randomRequest, randomRuleSet, rng } from "./random.mjs";

const SETS = Array.from({ length: 10 }, (_, i) => {
  const r = rng(4000 + i);
  const ruleSet = randomRuleSet(r, 15, { history: i % 4 !== 3 });
  return { ruleSet, cases: Array.from({ length: 400 }, () => JSON.stringify(randomRequest(r, ruleSet))) };
}).concat(Object.values(AWKWARD));

for (const engine of ENGINES)
  test(`${engine} gives the reference answer`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "polc-test-"));
    try {
      const tasks = SETS.map((s, i) => {
        const { files, model } = compile(s.ruleSet);
        writeFileSync(join(dir, `${i}.meta`), "");
        const at = mkdtempSync(join(dir, "s-"));
        for (const [f, t] of Object.entries(files)) writeFileSync(join(at, f), t);
        return { artifact: join(at, FILE[engine]), fallback: at, cases: s.cases, ref: reference(model) };
      });
      const got = await runAll(engine, tasks);
      tasks.forEach((t, i) => {
        assert.equal(got[i].loadError, undefined);
        t.cases.forEach((c, n) => {
          const want = answer(t.ref, JSON.parse(c));
          assert.ok(same(got[i][n], want), `${c}\nwant ${JSON.stringify(want)}\ngot ${JSON.stringify(got[i][n])}`);
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

test("the check accepts a harmless rewrite and catches a changed boundary, in every engine", async () => {
  const ruleSet = {
    format: "align-policy/1", name: "t", version: 1,
    schema: { actions: ["read"], resourceTypes: ["Doc"], attributes: { "principal.level": "int", "resource.sealed": "bool" } },
    rules: [
      { id: "P", effect: "permit", actions: "*", resourceTypes: "*", when: { op: "ge", left: { attr: "principal.level" }, right: { lit: 3 } } },
      { id: "F", effect: "forbid", actions: "*", resourceTypes: "*", when: { op: "eq", left: { attr: "resource.sealed" }, right: { lit: true } } },
    ],
  };
  const { files } = compile(ruleSet);
  const items = ENGINES.flatMap((engine) => {
    const text = files[FILE[engine]];
    const bad = text.replace(/>= 3\b/, "> 3");
    assert.notEqual(bad, text);
    const note = { cedar: "// note\n", js: "// note\n", sql: "-- note\n" }[engine] ?? "# note\n";
    return [{ id: `${engine} harmless`, ruleSet, engine, text: note + text }, { id: `${engine} defect`, ruleSet, engine, text: bad }];
  });
  for (const v of await checkMany(items)) {
    assert.equal(v.verdict, v.id.endsWith("defect") ? "mismatch" : "match", v.id);
    if (v.id.endsWith("defect")) assert.deepEqual(v.rules, ["P"]);
  }
});

test("a rule set outside the specification is refused whole", () => {
  const good = SETS[0].ruleSet;
  const cases = [
    { ...good, format: "other" }, { ...good, extra: 1 },
    { ...good, rules: [...good.rules, good.rules[0]] },
    { ...good, rules: [{ id: "x", effect: "permit", actions: ["none"], resourceTypes: "*" }] },
    { ...good, rules: [{ id: "x", effect: "permit", actions: "*", resourceTypes: "*", when: { op: "eq", left: { attr: "principal.level" }, right: { lit: "3" } } }] },
    { ...good, rules: [{ id: "x", effect: "permit", actions: "*", resourceTypes: "*", when: { op: "has", attr: "principal.nope" } }] },
  ];
  for (const c of cases) assert.throws(() => load(c), { name: "Error", message: /./ });
});
