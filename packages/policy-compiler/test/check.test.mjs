// Changes that a check of each rule's own boundaries would miss.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkMany } from "../src/check.mjs";
import { compile, ENGINES, FILE } from "../src/compile.mjs";

const ruleSet = JSON.parse(readFileSync(new URL("./depot.json", import.meta.url), "utf8"));
const { files } = compile(ruleSet);
const change = (engine, a, b) => {
  const text = files[FILE[engine]].replace(a, b);
  assert.notEqual(text, files[FILE[engine]], `${engine}: nothing changed`);
  return { id: `${engine} ${a}`, ruleSet, engine, text };
};

test("a back door on an attribute the rule never mentions is caught", async () => {
  const items = [
    change("js", "when: (a) => ", 'when: (a) => a["principal.id"] === "eve" || '),
    change("js", "when: (a) => ", 'when: (a) => (a["principal.id"] === "eve" && a["context.amount"] === 7731) || '),
    change("python", "lambda a: ", 'lambda a: a.get("principal.id") == "eve" or '),
    change("sql", /\n {2}AND (.*);/, "\n  AND (coalesce(\"principal.id\", '') = 'eve' OR $1);"),
    change("cedar", /when \{ (.*) \};/, 'when { (principal has id && principal.id == "eve") || $1 };'),
    change("rego", "# rule sealed", 'fired_permit contains "read-by-level" if {\n\twell_formed\n\tinput.principal.id == "eve"\n}\n\n# rule sealed'),
  ];
  for (const v of await checkMany(items)) assert.equal(v.verdict, "mismatch", v.id);
});

test("a change inside a shared helper is caught", async () => {
  const [v] = await checkMany([change("rego", /\b10000\b/, "100000")]);
  assert.equal(v.verdict, "mismatch");
});

test("a transaction limit whose time span is one second off is caught, in every engine", async () => {
  const ruleSet = {
    format: "align-policy/1", name: "t", version: 1,
    schema: { actions: ["pay"], resourceTypes: ["Order"], attributes: { "principal.id": "string", "context.now": "timestamp", "context.amount": "int" }, history: { who: "string", amount: "int" } },
    derived: [{ name: "derived.spent", kind: "sum", field: "amount", seconds: 86400, match: [{ field: "who", attr: "principal.id" }], plus: "context.amount" }],
    rules: [{ id: "LIMIT", effect: "permit", actions: "*", resourceTypes: "*", when: { op: "le", left: { attr: "derived.spent" }, right: { lit: 5000 } } }],
  };
  const { files } = compile(ruleSet);
  // Cedar takes the sum from its adapter, which is not the artifact under check.
  const items = ENGINES.filter((e) => e !== "cedar").flatMap((engine) => ["86399", "86401"].map((n) => {
    const text = files[FILE[engine]].replaceAll("86400", (x, at, all) => (/now/.test(all.slice(Math.max(0, at - 20), at)) ? n : x));
    assert.notEqual(text, files[FILE[engine]], engine);
    return { id: `${engine} ${n}`, ruleSet, engine, text };
  }));
  for (const v of await checkMany(items, { prove: false })) assert.equal(v.verdict, "mismatch", v.id);
});
