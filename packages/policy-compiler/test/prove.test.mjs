// The prover on every engine: made-up rule sets proved whole, planted changes never called equal, harmless rewrites proved,
// and anything it cannot read left unproved. Needs python3 with z3-solver; cvc5 is used when it is there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { compile, ENGINES, FILE } from "../src/compile.mjs";
import { AWKWARD } from "./awkward.mjs";
import { prove } from "../src/prove/cli.mjs";
import { randomRuleSet, rng } from "./random.mjs";

const skip = spawnSync("python3", ["-I", "-c", "import z3"]).status === 0 ? false : "the solvers are not installed";
const attr = (a) => ({ attr: a });
const lit = (v) => ({ lit: v });
const SMALL = {
  format: "align-policy/1", name: "t", version: 1,
  schema: {
    actions: ["read", "write"], resourceTypes: ["Doc", "Order"],
    attributes: { "principal.level": "int", "principal.id": "string", "principal.roles": "set", "resource.sealed": "bool", "context.now": "timestamp", "principal.a": "int", "principal.A": "int" },
    history: { who: "string", amount: "int" },
  },
  derived: [{ name: "derived.spent", kind: "sum", field: "amount", seconds: 3600, match: [{ field: "who", attr: "principal.id" }] }],
  rules: [
    { id: "P", effect: "permit", actions: ["read"], resourceTypes: "*", when: { op: "ge", left: attr("principal.level"), right: lit(3) } },
    { id: "T", effect: "permit", actions: ["write"], resourceTypes: ["Doc"], when: { op: "startsWith", left: attr("principal.id"), right: lit("ab") }, window: { days: [1, 2], start: 1380, end: 60, offset: -300 } },
    { id: "F", effect: "forbid", actions: "*", resourceTypes: "*", when: { op: "overlaps", left: attr("principal.roles"), right: { lits: ["x", "y"] } } },
    { id: "L", effect: "forbid", actions: "*", resourceTypes: "*", when: { op: "gt", left: attr("derived.spent"), right: lit(100) } },
    { id: "C", effect: "forbid", actions: "*", resourceTypes: "*", when: { op: "lt", left: attr("principal.A"), right: attr("principal.a") } },
  ],
};

for (const engine of ENGINES) {
  test(`${engine}: every rule of made-up rule sets is proved`, { skip }, async () => {
    for (const seed of [11, 12]) {
      const r = await prove(randomRuleSet(rng(seed), 25, { history: seed % 2 === 1 }), engine, { search: false });
      assert.deepEqual([r.verdict, r.rules.proved, r.notProved], ["equal", 26, []]);
    }
    assert.equal((await prove(SMALL, engine)).verdict, "equal");
  });

  const text = compile(SMALL).files[FILE[engine]];
  const change = (from, to) => {
    const out = text.replace(from, to);
    assert.notEqual(out, text, `${engine}: ${from}`);
    return out;
  };
  test(`${engine}: a changed rule is shown to differ, with a request`, { skip }, async () => {
    const changes = [[/>= 3\b/, "> 3"], [/1380/, "1381"], [/(["'])ab(\*?)\1/, "$1ac$2$1"], [/(["'])y\1/, "$1z$1"], [/> 100\b/, "> 101"]];
    const got = [];
    for (const [from, to] of changes) got.push(await prove(SMALL, engine, { text: change(from, to), search: false }));
    got.forEach((r, i) => {
      assert.equal(r.verdict, "different", `${engine} ${changes[i][0]} ${JSON.stringify(r.notProved)}`);
      assert.ok(r.different.every((d) => d.request && JSON.stringify(d.got) !== JSON.stringify(d.want)));
    });
  });
  test(`${engine}: a harmless rewrite is proved equal`, { skip }, async () => {
    assert.equal((await prove(SMALL, engine, { text: change(/>= 3\b/, "> 2"), search: false })).verdict, "equal");
  });
  test(`${engine}: a change outside the rules is never called equal`, { skip }, async () => {
    const outside = { cedar: [/^@id/m, "@note(\"x\")\n@id"], rego: ["not bad", "is_object(input)"], sql: ["json_valid(body) = 0", "json_valid(body) = 2"], python: ["MAX = 9007199254740991", "MAX = 9007199254740990"], js: ["const MAX = 9007199254740991", "const MAX = 9007199254740990"] }[engine];
    const r = await prove(SMALL, engine, { text: change(...outside), search: false });
    if (engine === "cedar") assert.equal(r.verdict, "equal"); // a note changes nothing, and the rest of Cedar's fixed code is not in this file
    else assert.equal(r.verdict, "not proved");
  });
}

test("the forms used for deep conditions and for more attributes than columns are read", { skip }, async () => {
  for (const name of ["conditions nested as deep as the format allows", "more attributes than an engine has columns"]) for (const engine of ["python", "sql"]) {
    const { ruleSet } = AWKWARD[name];
    const r = await prove(ruleSet, engine, { search: false, seconds: 100 });
    assert.equal(r.verdict, "equal", `${engine}, ${name}: ${JSON.stringify(r.notProved.slice(0, 2))}`);
  }
});
