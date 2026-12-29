// Runs Cedar artifacts in the real Cedar engine (its official WebAssembly build). Jobs as in js.mjs. The schema and the
// adapter are read from the artifact's own directory.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const cedar = createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs");
let n = 0;

export function open(source, schema, adapter) {
  const key = `j${n++}`;
  const parts = cedar.policySetTextToParts(source);
  if (parts.type !== "success") throw new Error(JSON.stringify(parts.errors));
  if (parts.policy_templates.length) throw new Error("templates are not expected");
  const sets = { all: {}, permit: {}, forbid: {} };
  for (const text of parts.policies) {
    const j = cedar.policyToJson(text);
    if (j.type !== "success") throw new Error(JSON.stringify(j.errors));
    const id = j.json.annotations?.id;
    if (!id || sets.all[id]) throw new Error("a policy id is missing or repeated");
    sets.all[id] = text;
    sets[j.json.effect][id] = text;
  }
  const ok = (a, what) => {
    if (a.type !== "success") throw new Error(`${what}: ${JSON.stringify(a.errors).slice(0, 2000)}`);
  };
  ok(cedar.preparseSchema(key, schema), "schema");
  const v = cedar.validate({ schema, policies: { staticPolicies: sets.all }, validationSettings: { mode: "strict" } });
  if (v.type !== "success" || v.validationErrors.length) throw new Error(`validation: ${JSON.stringify(v.validationErrors ?? v.errors).slice(0, 2000)}`);
  for (const k of Object.keys(sets)) ok(cedar.preparsePolicySet(`${key}.${k}`, { staticPolicies: sets[k] }), k);
  const ask = (set, c) => {
    const r = cedar.statefulIsAuthorized({
      principal: c.principal, action: c.action, resource: c.resource, context: c.context, entities: c.entities,
      preparsedPolicySetId: `${key}.${set}`, preparsedSchemaName: key, validateRequest: true,
    });
    if (r.type !== "success") throw new Error(JSON.stringify(r.errors).slice(0, 500));
    if (r.response.diagnostics.errors.length) throw new Error(JSON.stringify(r.response.diagnostics.errors).slice(0, 500));
    return { decision: r.response.decision === "allow" ? "permit" : "deny", reasons: r.response.diagnostics.reason.sort() };
  };
  return (q) => {
    const c = adapter.toCedar(q);
    if (!c) return { result: { decision: "deny", status: "malformed", reasons: [] }, fired: { permit: [], forbid: [], status: "malformed" } };
    const all = ask("all", c);
    return {
      result: { decision: all.decision, status: "ok", reasons: all.reasons },
      fired: { permit: ask("permit", c).reasons, forbid: ask("forbid", c).reasons, status: "ok" },
    };
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const line of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
    const j = JSON.parse(line);
    let run;
    try {
      const near = (f) => (existsSync(join(dirname(j.artifact), f)) ? join(dirname(j.artifact), f) : join(j.fallback, f));
      const adapter = await import(`${pathToFileURL(resolve(near("cedar.adapter.mjs"))).href}?v=${n}`);
      run = open(readFileSync(j.artifact, "utf8"), readFileSync(near("policy.cedarschema"), "utf8"), adapter);
    } catch (e) {
      writeFileSync(j.out, `${JSON.stringify({ loadError: String(e) })}\n`);
      continue;
    }
    const out = readFileSync(j.cases, "utf8").split("\n").filter(Boolean).map((c) => {
      try {
        return JSON.stringify(run(JSON.parse(c)));
      } catch (e) {
        return JSON.stringify({ error: String(e) });
      }
    });
    writeFileSync(j.out, `${out.join("\n")}\n`);
  }
}
