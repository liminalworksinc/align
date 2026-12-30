// Five real engines against the reference evaluator on made-up rule sets, and planted changes against the check.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("null is never read as a field left out", () => {
  const full = {
    format: "align-policy/1", name: "n", version: 1,
    schema: { actions: ["a"], resourceTypes: ["T"], attributes: { "context.now": "timestamp", "principal.n": "int", "principal.s": "string" }, history: { who: "string", n: "int" } },
    derived: [{ name: "derived.d", kind: "sum", field: "n", seconds: 60, match: [{ field: "who", attr: "principal.s" }], plus: "principal.n" }],
    machines: [{ id: "m", action: "a", resourceType: "T", state: "principal.s", to: "principal.s", transitions: [{ from: "x", to: "y", when: { op: "true" } }] }],
    rules: [{ id: "r", effect: "permit", actions: ["a"], resourceTypes: ["T"], when: { op: "and", args: [{ op: "eq", left: { attr: "principal.n" }, right: { lit: 1 } }, { op: "in", left: { attr: "principal.s" }, right: { lits: ["x"] } }] },
      window: { from: 1, until: 9, days: [1], start: 1, end: 2, offset: 60 } }],
  };
  load(full);
  let tried = 0;
  const walk = (o) => {
    for (const k of Object.keys(o)) {
      const old = o[k];
      o[k] = null;
      assert.throws(() => load(full), { name: "Error", message: /./ }, k);
      tried++;
      o[k] = old;
      if (typeof old === "object") walk(old);
    }
  };
  walk(full);
  assert.ok(tried > 50);
});

test("policy.sql reads the raw text itself, and refuses anything after a zero character", async () => {
  const s = { format: "align-policy/1", name: "raw", version: 1, schema: { actions: ["read"], resourceTypes: ["Doc"], attributes: {} }, rules: [{ id: "all", effect: "permit", actions: "*", resourceTypes: "*" }] };
  const dir = mkdtempSync(join(tmpdir(), "polc-test-"));
  try {
    writeFileSync(join(dir, FILE.sql), compile(s).files[FILE.sql]);
    const good = '{"action":"read","resourceType":"Doc"}';
    const [got] = await runAll("sql", [{ artifact: join(dir, FILE.sql), fallback: dir, cases: [good, `${good}\u0000`, `${good}\u0000junk`, `\u0000${good}`, `${good} x`] }]);
    assert.deepEqual(got.map((x) => x.result.status), ["ok", ...Array(4).fill("malformed")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the OPA runner calls text after a request, and numbers OPA cannot hold, malformed", async () => {
  const s = { format: "align-policy/1", name: "raw", version: 1, schema: { actions: ["read"], resourceTypes: ["Doc"], attributes: { "principal.level": "int" } }, rules: [{ id: "all", effect: "permit", actions: "*", resourceTypes: "*" }] };
  const dir = mkdtempSync(join(tmpdir(), "polc-test-"));
  try {
    writeFileSync(join(dir, FILE.rego), compile(s).files[FILE.rego]);
    const good = '{"action":"read","resourceType":"Doc","principal":{"level":1}}';
    const [got] = await runAll("rego", [{ artifact: join(dir, FILE.rego), fallback: dir, cases: [good, `${good} x`, `${good}${good}`, `${good}\u0000`, good.replace("1", "1e1000000")] }]);
    assert.deepEqual(got.map((x) => x.result.status), ["ok", ...Array(4).fill("malformed")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requests with several and repeated members show a rule rewritten with a slip, also when the slip is outside the rule", async () => {
  const s = { format: "align-policy/1", name: "roles", version: 1, schema: { actions: ["read"], resourceTypes: ["Doc"], attributes: { "principal.roles": "set", "principal.level": "int" } },
    rules: [{ id: "roles", effect: "permit", actions: "*", resourceTypes: "*", when: { op: "overlaps", left: { attr: "principal.roles" }, right: { lits: ["admin", "chief"] } } },
      { id: "last", effect: "forbid", actions: "*", resourceTypes: "*", when: { op: "lt", left: { attr: "principal.level" }, right: { lit: 0 } } }] };
  const text = compile(s).files[FILE.js];
  const slip = (body) => {
    const out = text.replace("if (r.when(a)) out", 'if (r.id === "roles" ? has(request.principal?.roles) : r.when(a)) out').replace("export function fired", `function has(roles) {\n  if (roles === undefined) return false;\n  ${body}\n}\n\nexport function fired`);
    assert.notEqual(out, text);
    return out;
  };
  const S = 'const S = new Set(["admin", "chief"]);';
  const items = [
    ["right", `${S} return roles.some((x) => S.has(x));`],
    ["guest", `${S} const own = roles.filter((x) => S.has(x)); if (roles.some((x) => x === "guest" && own.length > 0)) return false; return own.length > 0;`],
    ["repeats", `${S} const once = [...new Set(roles)]; for (let i = 0; i < once.length; i++) if (S.has(roles[i])) return true; return false;`],
  ].map(([id, body]) => ({ id, ruleSet: s, engine: "js", text: slip(body) }));
  const got = await checkMany(items, { prove: false });
  assert.deepEqual(got.map((v) => v.verdict), ["match", "mismatch", "mismatch"]);
});

test("SQL: near twins in the history, a missing added attribute and a line that is no request show slips", async () => {
  const s = JSON.parse(readFileSync(new URL("depot.json", import.meta.url), "utf8"));
  const text = compile(s).files[FILE.sql];
  const swap = (a, b) => {
    assert.ok(text.includes(a), a);
    return text.replace(a, b);
  };
  const same = 'json_extract(h.value, \'$."who"\') = "principal.id"';
  const level = '"principal.level" >= "resource.level"';
  const items = [
    ["harmless", swap(level, '"resource.level" <= "principal.level"')],
    ["twins", swap(same, `${same} AND NOT EXISTS (SELECT 1 FROM json_each(history) e WHERE json_extract(e.value, '$."amount"') = json_extract(h.value, '$."amount"') AND json_extract(e.value, '$."who"') <> json_extract(h.value, '$."who"'))`)],
    ["two entries", swap(level, `${level} AND (history IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(history) h, json_each(history) e WHERE json_extract(e.value, '$."at"') <> json_extract(h.value, '$."at"')))`)],
    ["stops", swap("CREATE INDEX fired_id", "CREATE TEMP TABLE none (id TEXT PRIMARY KEY);\nDELETE FROM none WHERE id IN (SELECT id FROM requests WHERE json_extract(body, '$.action') = 'read');\nCREATE INDEX fired_id")],
  ].map(([id, t]) => ({ id, ruleSet: s, engine: "sql", text: t }));
  const got = await checkMany(items, { prove: false });
  assert.deepEqual(got.map((v) => [v.id, v.verdict]), items.map((x) => [x.id, x.id === "harmless" ? "match" : "mismatch"]));
});

test("numbers past what an engine can hold show a changed whole-number test", async () => {
  const depot = JSON.parse(readFileSync(new URL("depot.json", import.meta.url), "utf8"));
  const text = compile(depot).files["policy.py"];
  const order = text.replace("return lo <= v <= hi and v == int(v)", "return v == int(v) and lo <= v <= hi");
  assert.notEqual(order, text);
  const files = Object.fromEntries(ENGINES.map((e) => [e, compile(depot).files[FILE[e]]]));
  const items = [{ id: "overflow", ruleSet: depot, engine: "python", text: order }, ...Object.entries(files).map(([e, t]) => ({ id: e, ruleSet: depot, engine: e, text: `${t}\n` }))];
  const got = await checkMany(items, { prove: false });
  assert.deepEqual(got.map((v) => [v.id, v.verdict]), [["overflow", "mismatch"], ...Object.keys(files).map((e) => [e, "match"])]);
});
