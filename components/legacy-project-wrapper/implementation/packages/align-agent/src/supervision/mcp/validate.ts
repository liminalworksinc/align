// A strict validator for the JSON Schema subset the MCP tool schemas use: type, enum, const, properties, required,
// additionalProperties:false, items, minItems/maxItems, minLength/maxLength, pattern, minimum/maximum, oneOf, anyOf.
// Unknown keys in tool arguments are rejected, so a misspelled filter never silently widens a query.

export type Schema = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  oneOf?: Schema[];
  anyOf?: Schema[];
  description?: string;
  default?: unknown;
};

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(want: string, v: unknown): boolean {
  const t = typeOf(v);
  return want === t || (want === "number" && t === "integer");
}

export function validate(schema: Schema, v: unknown, at = "$"): string[] {
  const errs: string[] = [];
  if (schema.oneOf) {
    const ok = schema.oneOf.filter((s) => validate(s, v, at).length === 0).length;
    if (ok !== 1) errs.push(`${at}: must match exactly one allowed shape${ok === 0 ? `; closest error: ${validate(schema.oneOf[0], v, at)[0] ?? "none"}` : ""}`);
    return errs;
  }
  if (schema.anyOf) {
    if (!schema.anyOf.some((s) => validate(s, v, at).length === 0)) errs.push(`${at}: does not match any allowed shape`);
    return errs;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, v))) return [`${at}: expected ${types.join(" or ")}, got ${typeOf(v)}`];
  }
  if (schema.const !== undefined && v !== schema.const) errs.push(`${at}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => e === v)) errs.push(`${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if (typeof v === "string") {
    if (schema.minLength != null && v.length < schema.minLength) errs.push(`${at}: shorter than ${schema.minLength}`);
    if (schema.maxLength != null && v.length > schema.maxLength) errs.push(`${at}: longer than ${schema.maxLength}`);
    if (schema.pattern != null && !new RegExp(schema.pattern).test(v)) errs.push(`${at}: must match ${schema.pattern}`);
  }
  if (typeof v === "number") {
    if (schema.minimum != null && v < schema.minimum) errs.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum != null && v > schema.maximum) errs.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(v)) {
    if (schema.minItems != null && v.length < schema.minItems) errs.push(`${at}: needs at least ${schema.minItems} items`);
    if (schema.maxItems != null && v.length > schema.maxItems) errs.push(`${at}: allows at most ${schema.maxItems} items`);
    if (schema.items) v.forEach((x, i) => errs.push(...validate(schema.items as Schema, x, `${at}[${i}]`)));
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const r of schema.required ?? []) if (o[r] === undefined) errs.push(`${at}.${r}: required`);
    for (const [k, val] of Object.entries(o)) {
      const ps = schema.properties?.[k];
      if (ps) errs.push(...validate(ps, val, `${at}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${at}.${k}: unknown field`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") errs.push(...validate(schema.additionalProperties, val, `${at}.${k}`));
    }
  }
  return errs;
}
