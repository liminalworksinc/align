// Reads a Cedar schema (either form) with Cedar's own parser and gives fully named, fully expanded types.
import { createRequire } from "node:module";
import { Refuse } from "./formula.mjs";
import { kindOf, uid, uidText } from "./cedar-values.mjs";
export const cedar = createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs");
const errors = (r) => (r.errors ?? []).map((e) => e.message).join("; ").slice(0, 300);
const BASE = { Long: "Long", String: "String", Bool: "Bool", Boolean: "Bool", decimal: "decimal", ipaddr: "ipaddr", datetime: "datetime", duration: "duration" };

export function readSchema(text) {
  let source = text;
  if (/^\s*\{/.test(text) || /^\s*$/.test(text)) {
    const r = cedar.schemaToText(text.trim() ? JSON.parse(text) : {});
    if (r.type !== "success") throw new Refuse(`the schema does not load in Cedar: ${errors(r)}`, "schema");
    source = r.text;
  }
  const r = cedar.schemaToJsonWithResolvedTypes(source);
  if (r.type !== "success") throw new Refuse(`the schema does not load in Cedar: ${errors(r)}`, "schema");
  const full = (ns, n) => (ns ? `${ns}::${n}` : n);
  const common = new Map();
  for (const [ns, d] of Object.entries(r.json)) for (const [n, t] of Object.entries(d.commonTypes ?? {})) common.set(full(ns, n), t);
  const expand = (t) => {
    if (!t) return undefined;
    if (common.has(t.type)) return expand(common.get(t.type));
    if (t.type === "Set") return { type: "Set", element: expand(t.element) };
    if (t.type === "Record") return { type: "Record", attributes: Object.fromEntries(Object.entries(t.attributes ?? {}).map(([k, x]) => [k, { ...expand(x), required: x.required !== false }])) };
    if (t.type === "Entity") return { type: "Entity", name: t.name };
    const b = BASE[t.type.replace(/^__cedar::/, "")];
    if (!b) throw new Refuse(`the schema uses the type "${t.type}", which is not known here`, "schema");
    return { type: b };
  };
  const entityTypes = new Map();
  const actions = new Map();
  for (const [ns, d] of Object.entries(r.json)) {
    for (const [n, e] of Object.entries(d.entityTypes ?? {})) entityTypes.set(full(ns, n), { shape: expand(e.shape) ?? { type: "Record", attributes: {} }, tags: expand(e.tags), choices: e.enum, parents: e.memberOfTypes ?? [] });
    for (const [n, a] of Object.entries(d.actions ?? {})) {
      const type = full(ns, "Action");
      const at = a.appliesTo ?? {};
      actions.set(uidText(type, n), {
        uid: uid(type, n), principals: at.principalTypes ?? [], resources: at.resourceTypes ?? [], context: expand(at.context) ?? { type: "Record", attributes: {} },
        memberOf: (a.memberOf ?? []).map((p) => uidText(p.type ?? type, p.id)),
      });
    }
  }
  return { entityTypes, actions };
}

// Says why a value does not have the type, or nothing when it does.
export function mismatch(v, t) {
  const k = kindOf(v);
  if (k !== t.type) return `${k} where the schema says ${t.type}`;
  if (k === "Entity") return v.type === t.name ? undefined : `${v.type} where the schema says ${t.name}`;
  if (k === "Set") {
    for (const x of v.items) {
      const m = t.element && mismatch(x, t.element);
      if (m) return m;
    }
  }
  if (k === "Record") return fields(v.m, t.attributes);
  return undefined;
}
export function fields(m, attributes) {
  for (const [k, x] of m) {
    if (!Object.hasOwn(attributes, k)) return `"${k}", which the schema does not have`;
    const bad = mismatch(x, attributes[k]);
    if (bad) return bad;
  }
  for (const [k, t] of Object.entries(attributes)) if (t.required && !m.has(k)) return `no "${k}", which the schema requires`;
  return undefined;
}
