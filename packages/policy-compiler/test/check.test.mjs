// Changes that a check of each rule's own boundaries would miss.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkMany } from "../src/check.mjs";
import { compile, FILE } from "../src/compile.mjs";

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
