// polc import --from FORM FILE [--schema FILE] [--refs DIR] [--obligations carry] [--functions facts] [--tables readable] --out RULES.json
// polc conform --from cedar|xacml --suite DIR [--policies-only]
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { load, RuleSetError } from "../model.mjs";
import { Refuse } from "./formula.mjs";
import { mapToJson } from "./map.mjs";

export const FORMS = ["json", "english", "csv", "cedar", "xacml", "sql"];
const USAGE = `Usage:
  polc import --from ${FORMS.join("|")} FILE [--schema FILE] [--refs DIR] [--obligations carry] [--functions facts] [--tables readable] --out RULES.json
  polc conform --from cedar|xacml --suite DIR [--policies-only] [--obligations carry]
  polc conform --from sql --suite DIR --policies-only [--functions facts] [--tables readable]
"sql" reads PostgreSQL row-level security (CREATE POLICY). Cedar, XACML and SQL also give RULES.map.json: how a request of the source engine becomes a request of the rule set.`;

export async function importText(form, text, options) {
  let r;
  if (form === "json") {
    const refused = [];
    try {
      r = { ruleSet: JSON.parse(text), notes: [] };
    } catch (e) {
      refused.push({ refused: `this is not JSON: ${e.message}`, where: options.file });
      throw Object.assign(new Refuse(refused[0].refused, options.file), { all: refused });
    }
    if (Array.isArray(r.ruleSet?.rules)) for (const [i, x] of r.ruleSet.rules.entries()) if (x && typeof x === "object") x.source ??= { form: "json", ref: `${options.file}#rules/${i}` };
  } else if (form === "english") r = (await import("./english.mjs")).importEnglish(text, options);
  else if (form === "csv") r = (await import("./csv.mjs")).importCsv(text, options);
  else if (form === "cedar") r = (await import("./cedar.mjs")).importCedar(text, options);
  else if (form === "sql") r = (await import("./rls.mjs")).importRls(text, options);
  else r = (await import("./xacml.mjs")).importXacml(text, options);
  // The compiler's own reading is the last word on whether the result is a rule set.
  try {
    load(r.ruleSet);
  } catch (e) {
    if (!(e instanceof RuleSetError)) throw e;
    throw Object.assign(new Refuse(e.message, options.file), { all: [{ refused: e.message, where: options.file }] });
  }
  return r;
}

export async function run(argv) {
  const { values: o, positionals: [cmd, file] } = parseArgs({
    args: argv, allowPositionals: true,
    options: { from: { type: "string" }, schema: { type: "string" }, refs: { type: "string" }, obligations: { type: "string" }, functions: { type: "string" }, tables: { type: "string" }, out: { type: "string" }, suite: { type: "string" }, "policies-only": { type: "boolean" }, workers: { type: "string" }, cases: { type: "string" } },
  });
  if ((o.functions ?? "facts") !== "facts" || (o.tables ?? "readable") !== "readable") {
    console.error(USAGE);
    return 1;
  }
  if (cmd === "conform" && ["cedar", "xacml"].includes(o.from) && o.suite) return (await import("./conform.mjs")).conform(o);
  if (cmd === "conform" && o.from === "sql" && o.suite && o["policies-only"]) return (await import("./conform-rls.mjs")).rlsCorpus(o);
  if (cmd !== "import" || !FORMS.includes(o.from) || !file || !o.out || (o.obligations !== undefined && o.obligations !== "carry")) {
    console.error(USAGE);
    return 1;
  }
  const say = (x) => console.log(JSON.stringify(x));
  try {
    const r = await importText(o.from, readFileSync(file, "utf8"), {
      file: basename(file), name: basename(file).replace(/\.[^.]*$/, ""), obligations: o.obligations, functions: o.functions, tables: o.tables,
      ...(o.schema ? { schema: readFileSync(o.schema, "utf8") } : {}),
      ...(o.refs ? { refs: readdirSync(o.refs).filter((f) => f.endsWith(o.from === "sql" ? ".sql" : ".xml") && f !== basename(file)).sort().map((f) => readFileSync(join(o.refs, f), "utf8")) } : {}),
    });
    writeFileSync(o.out, `${JSON.stringify(r.ruleSet, null, 2)}\n`);
    if (r.map) writeFileSync(o.out.replace(/(\.json)?$/, ".map.json"), `${mapToJson(r.map)}\n`);
    for (const n of r.notes) say(n);
    return 0;
  } catch (e) {
    if (!(e instanceof Refuse)) throw e;
    for (const x of e.all ?? [{ refused: e.reason, where: e.where }]) say(x);
    return 5;
  }
}
