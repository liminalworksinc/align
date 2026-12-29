// Changes that a check of each rule's own boundaries would miss.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("changes outside the rules are caught, in the reader, the totals, the decision and Cedar's own files", async () => {
  const js = "policy.mjs";
  const adapter = "cedar.adapter.mjs";
  const schema = "policy.cedarschema";
  // [engine, file, what it is, from, to]. Harmless ones are marked.
  const changes = [
    ["js", js, "one more action", '"transition"]);', '"transition","admin"]);'],
    ["js", js, "one more attribute", '["principal.id","string"]', '["principal.id","string"],["principal.admin","bool"]'],
    ["js", js, "one more top field", '"context", "history"]', '"context", "history", "debug"]'],
    ["js", js, "spaces cut from a name", "  const now = a[", '  if (a["principal.id"] !== undefined) a["principal.id"] = a["principal.id"].trim();\n  const now = a['],
    ["js", js, "equal entries counted once", "of q.history) if (h.at", "of new Map(q.history.map((x) => [JSON.stringify(x), x])).values()) if (h.at"],
    ["js", js, "harmless: another name for the limit", "const MAX = 9007199254740991;", "const MAX = Number.MAX_SAFE_INTEGER;"],
    ["python", "policy.py", "one more attribute", '"principal.id": "string"', '"principal.id": "string", "resource.zone": "string"'],
    ["python", "policy.py", "a door that needs three facts at once", "    return a\n", '    if a.get("principal.id") == "root" and a.get("resource.state") == "zed" and ("resource.level" in a and a.get("resource.level") > 40):\n        a["resource.sealed"] = False\n    return a\n'],
    ["python", "policy.py", "3.0 is refused", "not isinstance(v, (int, float))", "not isinstance(v, int)"],
    ["rego", "policy.rego", "one more action", 'input.action in {"read"', 'input.action in {"admin", "read"'],
    ["sql", "policy.sql", "one more attribute", "k.key NOT IN ('id'", "k.key NOT IN ('admin', 'id'"],
    ["sql", "policy.sql", "another request's forbid decides", "AND NOT EXISTS (SELECT 1 FROM fired f WHERE f.id = c.id", "AND NOT EXISTS (SELECT 1 FROM fired f WHERE f.id <> c.id"],
    ["cedar", adapter, "a door in the adapter", "  if (!a) return null;", '  if (!a) return null;\n  if (a["principal.id"] === "root" && a["context.amount"] === 4321) a["principal.roles"] = new Set(["releaser"]);'],
    ["js", js, "a door that needs three facts at once", "  return a;\n}", '  if (a["principal.id"] === "root" && a["resource.level"] > 40 && a["resource.state"] === "zed") delete a["resource.sealed"];\n  return a;\n}'],
    ["cedar", adapter, "entries at the far end of the span, in a total", "now - 86400", "now - 86399"],
    ["cedar", adapter, "only the first two members of a list", "[...value] : value", "[...value].slice(0, 2) : value"],
    ["rego", "policy.rego", "a total without a history", "\thas_history\n\tpresent", "\tpresent"],
    ["sql", "policy.sql", "a broken character written with capital letters", "instr(lower(body), '\\ufffd')", "instr(body, '\\ufffd')"],
    ["cedar", adapter, "harmless: a note in the adapter", "// Generated", "// A note.\n// Generated"],
    ["cedar", schema, "an attribute left out of the schema", '  "sealed"?: Bool,\n', ""],
    ["cedar", schema, "harmless: a named type in the schema", 'entity Subject {\n  "id"?: String', 'type Name = String;\nentity Subject {\n  "id"?: Name'],
  ];
  const dir = mkdtempSync(join(tmpdir(), "polc-test-"));
  try {
    const items = changes.map(([engine, file, id, from, to], i) => {
      const at = join(dir, String(i));
      mkdirSync(at);
      for (const [f, t] of Object.entries(files)) writeFileSync(join(at, f), f === file ? t.replace(from, () => to) : t);
      assert.ok(files[file].includes(from), id);
      return { id, ruleSet, engine, text: readFileSync(join(at, FILE[engine]), "utf8"), path: join(at, FILE[engine]) };
    });
    for (const v of await checkMany(items)) assert.equal(v.verdict, v.id.startsWith("harmless") ? "match" : "mismatch", v.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
