import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { cedarRequest, importCedar } from "./cedar.mjs";
import { parseJson } from "./cedar-values.mjs";
import { Refuse } from "./formula.mjs";

export const files = (dir, test) => {
  const out = [];
  const walk = (d) => {
    for (const n of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (n.isDirectory()) walk(join(d, n.name));
      else if (n.isFile() && test(n.name)) out.push(join(d, n.name));
    }
  };
  if (statSync(dir).isFile()) return [dir];
  walk(dir);
  return out;
};
const why = (e) => (e instanceof Refuse ? e.reason : `${e.message}`);

// Each file with "policies" and "requests" is one test document; each of its requests is one test.
export function cedarTests(dir) {
  const units = [];
  const refused = [];
  const text = new Map();
  const read = (f) => (text.has(f) ? text.get(f) : (text.size > 200 && text.clear(), text.set(f, readFileSync(f, "utf8")), text.get(f)));
  for (const f of files(dir, (n) => n.endsWith(".json") && !n.endsWith(".entities.json"))) {
    let j;
    try {
      j = parseJson(read(f));
    } catch {
      continue;
    }
    if (!Array.isArray(j?.requests) || typeof j.policies !== "string") continue;
    const id = relative(dir, f).split(sep).join("/").replace(/\.json$/, "");
    // Paths in a test start at the suite's root, or at a folder that has another name here.
    const find = (p) => {
      const parts = p.split("/");
      for (let i = 0; i < parts.length; i++) {
        const c = join(dir, ...parts.slice(i).filter((x) => x !== ".."));
        if (existsSync(c)) return c;
      }
      throw new Refuse(`the suite has no file ${p}`);
    };
    const each = (reason) => j.requests.forEach((_, i) => refused.push({ id: `${id}#${i}`, outcome: "refused", reason }));
    let imported;
    let entities;
    try {
      const schema = j.schema === undefined ? undefined : read(find(j.schema));
      imported = importCedar(read(find(j.policies)), { schema, file: j.policies.split("/").at(-1) });
      entities = typeof j.entities === "string" ? parseJson(read(find(j.entities))) : j.entities;
    } catch (e) {
      each(why(e));
      continue;
    }
    const unit = { ruleSet: imported.ruleSet, cases: [], tests: [] };
    const cache = {};
    for (const [i, q] of j.requests.entries()) {
      const t = { id: `${id}#${i}`, expect: { decision: q.decision === "allow" ? "permit" : "deny", reasons: q.reason } };
      if (!q.principal || !q.resource || !q.action) {
        refused.push({ id: t.id, outcome: "refused", reason: "the request leaves the principal, action or resource open" });
        continue;
      }
      try {
        unit.cases.push(cedarRequest(imported.map, { ...q, entities }, cache));
        unit.tests.push(t);
      } catch (e) {
        refused.push({ id: t.id, outcome: "refused", reason: `request: ${why(e)}` });
      }
    }
    const sources = new Map(imported.ruleSet.rules.map((r) => [r.id, r.source.policy]));
    unit.reasons = (list) => list.map((r) => sources.get(r)).sort();
    unit.constant = !Object.keys(imported.ruleSet.schema.attributes).length;
    unit.prepared = imported.map.attributes.some((a) => JSON.stringify(a.term, (_, v) => (typeof v === "bigint" ? 0 : v)).includes('"fn"'));
    units.push(unit);
  }
  return { units, refused };
}
