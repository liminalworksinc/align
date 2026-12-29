// One approved rule set in, five deployable artifacts out. Pure: the same rule set always gives the same bytes.
import { load } from "./model.mjs";
import { plan } from "./lower.mjs";
import { emitJs } from "./emit-js.mjs";
import { emitPython } from "./emit-python.mjs";
import { emitCedar, emitCedarSchema, emitCedarAdapter } from "./emit-cedar.mjs";
import { emitSql } from "./emit-sql.mjs";
import { emitRego } from "./emit-rego.mjs";

export const ENGINES = ["cedar", "rego", "sql", "python", "js"];
export const FILE = { cedar: "policy.cedar", rego: "policy.rego", sql: "policy.sql", python: "policy.py", js: "policy.mjs" };

export function compile(ruleSet) {
  const model = load(ruleSet);
  const p = plan(model);
  return {
    model,
    files: {
      "policy.cedar": emitCedar(p),
      "policy.cedarschema": emitCedarSchema(p),
      "cedar.adapter.mjs": emitCedarAdapter(p),
      "policy.rego": emitRego(p),
      "policy.sql": emitSql(p),
      "policy.py": emitPython(p),
      "policy.mjs": emitJs(p),
    },
  };
}
