// Reads an approved rule set (SPEC.md sections 2 and 5 to 8), rejects anything outside the specification, and returns
// the plain form every later step uses: a flat list of rules, each with one condition.
const MAX = 9007199254740991;
const TS_MAX = 253402300799;
const NAME = /^(principal|resource|context)\.[A-Za-z_][A-Za-z0-9_]*$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RULE_ID = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const own = Object.prototype.hasOwnProperty;
const has = (o, k) => own.call(o, k);

export class RuleSetError extends Error {
  constructor(where, what) {
    super(`${where}: ${what}`);
    this.where = where;
  }
}
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const goodString = (s) => typeof s === "string" && !s.includes("\u0000") && !s.includes("\uFFFD") && s.isWellFormed();
const goodInt = (n) => typeof n === "number" && Number.isInteger(n) && Math.abs(n) <= MAX;
const numeric = (t) => t === "int" || t === "timestamp";

export function load(input) {
  const rs = input;
  const bad = (where, what) => {
    throw new RuleSetError(where, what);
  };
  const keys = (o, allowed, where) => {
    if (!isObj(o)) bad(where, "must be an object");
    for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(where, `unknown field "${k}"`);
  };
  keys(rs, ["format", "name", "version", "schema", "derived", "machines", "rules"], "rule set");
  if (rs.format !== "align-policy/1") bad("format", 'must be "align-policy/1"');
  if (rs.name !== undefined && !goodString(rs.name)) bad("name", "must be text");
  if (rs.version !== undefined && !goodInt(rs.version)) bad("version", "must be a whole number");
  const schema = rs.schema;
  keys(schema, ["actions", "resourceTypes", "attributes", "history"], "schema");
  const names = (list, where) => {
    if (!Array.isArray(list) || !list.length) bad(where, "must be a list with at least one name");
    for (const n of list) if (!goodString(n)) bad(where, "names must be text");
    if (new Set(list).size !== list.length) bad(where, "names must be different");
    return [...list];
  };
  const actions = names(schema.actions, "schema.actions");
  const resourceTypes = names(schema.resourceTypes, "schema.resourceTypes");
  if (!isObj(schema.attributes)) bad("schema.attributes", "must be an object");
  const types = new Map();
  for (const [n, t] of Object.entries(schema.attributes)) {
    if (!NAME.test(n)) bad("schema.attributes", `"${n}" is not a valid attribute name`);
    if (!["string", "int", "bool", "set", "timestamp"].includes(t)) bad(n, `unknown type "${t}"`);
    if (n === "context.now" && t !== "timestamp") bad(n, "must be a timestamp");
    types.set(n, t);
  }
  const needNow = (where) => types.has("context.now") || bad(where, "needs context.now in the schema");
  let history = null;
  if (schema.history !== undefined) {
    if (!isObj(schema.history)) bad("schema.history", "must be an object");
    needNow("schema.history");
    history = new Map([["at", "timestamp"]]);
    for (const [n, t] of Object.entries(schema.history)) {
      if (!IDENT.test(n) || n === "at") bad("schema.history", `"${n}" is not a valid field name`);
      if (!["string", "int", "bool"].includes(t)) bad(`history.${n}`, `unknown type "${t}"`);
      history.set(n, t);
    }
  }
  const base = new Map(types);
  const derived = [];
  if (rs.derived !== undefined && !Array.isArray(rs.derived)) bad("derived", "must be a list");
  for (const [i, d] of (rs.derived ?? []).entries()) {
    const w = `derived[${i}]`;
    keys(d, ["name", "kind", "field", "seconds", "match", "plus"], w);
    if (!history) bad(w, "needs schema.history");
    if (typeof d.name !== "string" || !d.name.startsWith("derived.") || !IDENT.test(d.name.slice(8))) bad(w, "name must be derived.NAME");
    if (types.has(d.name)) bad(w, `"${d.name}" is defined twice`);
    if (d.kind !== "sum" && d.kind !== "count") bad(w, "kind must be sum or count");
    if (d.kind === "sum" && history.get(d.field) !== "int") bad(w, "field must be an int history field");
    if (d.kind === "count" && (d.field !== undefined || d.plus !== undefined)) bad(w, "count takes no field or plus");
    if (!goodInt(d.seconds) || d.seconds < 1 || d.seconds > 315360000) bad(w, "seconds must be from 1 to 315360000");
    if (d.plus !== undefined && base.get(d.plus) !== "int") bad(w, "plus must name an int attribute");
    const match = d.match === undefined ? [] : d.match;
    if (!Array.isArray(match)) bad(w, "match must be a list");
    for (const m of match) {
      keys(m, ["field", "attr"], w);
      const ft = history.get(m.field);
      const at = base.get(m.attr);
      if (!ft || !at || at === "set" || ft !== at) bad(w, `cannot match ${m.field} with ${m.attr}`);
    }
    derived.push({ name: d.name, kind: d.kind, field: d.field, seconds: d.seconds, match: match.map((m) => ({ ...m })), plus: d.plus });
    types.set(d.name, "int");
  }

  const literal = (v, where) => {
    if (typeof v === "string") return goodString(v) ? "string" : bad(where, "text holds a character that is not allowed");
    if (typeof v === "boolean") return "bool";
    if (goodInt(v)) return "int";
    return bad(where, "a literal must be text, a whole number or true/false");
  };
  const operand = (o, where) => {
    if (!isObj(o) || Object.keys(o).length !== 1) bad(where, "an operand is {attr} or {lit}");
    if (has(o, "attr")) {
      const t = types.get(o.attr);
      if (!t) bad(where, `"${o.attr}" is not declared`);
      return t;
    }
    if (has(o, "lit")) return literal(o.lit, where);
    return bad(where, "an operand is {attr} or {lit}");
  };
  const setOperand = (o, where) => {
    if (!isObj(o) || Object.keys(o).length !== 1) bad(where, "a set operand is {attr} or {lits}");
    if (has(o, "attr")) {
      if (types.get(o.attr) !== "set") bad(where, `"${o.attr}" is not a declared set`);
    } else if (has(o, "lits")) {
      if (!Array.isArray(o.lits) || !o.lits.length || !o.lits.every(goodString)) bad(where, "lits must be a non-empty list of text");
    } else bad(where, "a set operand is {attr} or {lits}");
  };
  const expr = (e, where, depth = 0) => {
    if (depth > 200) bad(where, "nested too deeply");
    if (!isObj(e)) bad(where, "must be an expression");
    const only = (...k) => keys(e, ["op", ...k], where);
    switch (e.op) {
      case "true":
      case "false":
        return only();
      case "and":
      case "or":
        only("args");
        if (!Array.isArray(e.args) || !e.args.length) bad(where, `${e.op} needs at least one argument`);
        return e.args.forEach((a, i) => expr(a, `${where}.${e.op}[${i}]`, depth + 1));
      case "not":
        only("arg");
        return expr(e.arg, `${where}.not`, depth + 1);
      case "has":
        only("attr");
        if (!types.has(e.attr)) bad(where, `"${e.attr}" is not declared`);
        return;
      case "eq":
      case "ne":
      case "lt":
      case "le":
      case "gt":
      case "ge": {
        only("left", "right");
        const l = operand(e.left, where);
        const r = operand(e.right, where);
        if (!has(e.left, "attr") && !has(e.right, "attr")) bad(where, "one side must be an attribute");
        const ok = (numeric(l) && numeric(r)) || ((e.op === "eq" || e.op === "ne") && l === r && (l === "string" || l === "bool"));
        if (!ok) bad(where, `cannot apply ${e.op} to ${l} and ${r}`);
        return;
      }
      case "in":
        only("left", "right");
        if (operand(e.left, where) !== "string") bad(where, "the left side of in must be text");
        setOperand(e.right, where);
        if (!has(e.left, "attr") && !has(e.right, "attr")) bad(where, "one side must be an attribute");
        return;
      case "subset":
      case "overlaps":
        only("left", "right");
        setOperand(e.left, where);
        setOperand(e.right, where);
        if (!has(e.left, "attr") && !has(e.right, "attr")) bad(where, "one side must be an attribute");
        return;
      case "startsWith":
      case "endsWith":
      case "contains":
        only("left", "right");
        if (operand(e.left, where) !== "string" || !has(e.left, "attr")) bad(where, "the left side must be a text attribute");
        if (!isObj(e.right) || !has(e.right, "lit") || Object.keys(e.right).length !== 1 || !goodString(e.right.lit) || !e.right.lit)
          bad(where, "the right side must be non-empty text");
        return;
      default:
        return bad(where, `unknown operator "${e.op}"`);
    }
  };
  const windowExpr = (w, where) => {
    keys(w, ["from", "until", "days", "start", "end", "offset"], where);
    needNow(where);
    if (["from", "until", "days", "start"].every((k) => w[k] === undefined)) bad(where, "needs from, until, days or start");
    for (const k of ["from", "until"]) if (w[k] !== undefined && !(goodInt(w[k]) && w[k] >= 0 && w[k] <= TS_MAX)) bad(where, `${k} must be a timestamp`);
    if ((w.start === undefined) !== (w.end === undefined)) bad(where, "start and end come together");
    for (const k of ["start", "end"]) if (w[k] !== undefined && !(goodInt(w[k]) && w[k] >= 0 && w[k] <= 1439)) bad(where, `${k} must be from 0 to 1439`);
    if (w.offset !== undefined && !(goodInt(w.offset) && Math.abs(w.offset) <= 840)) bad(where, "offset must be from -840 to 840");
    if (w.days !== undefined && !(Array.isArray(w.days) && w.days.length && w.days.every((d) => goodInt(d) && d >= 0 && d <= 6))) bad(where, "days must be a list of 0 to 6");
    return { op: "window", from: w.from, until: w.until, days: w.days && [...new Set(w.days)].sort(), start: w.start, end: w.end, offset: (w.offset ?? 0) + 0 };
  };

  const rules = [];
  const ids = new Set();
  const addId = (id, where) => {
    if (ids.has(id)) bad(where, `id "${id}" is used twice`);
    ids.add(id);
  };
  const scope = (v, all, where) => {
    if (v === "*") return [...all];
    if (!Array.isArray(v) || !v.length) bad(where, 'must be "*" or a non-empty list');
    for (const n of v) if (!all.includes(n)) bad(where, `"${n}" is not declared`);
    return [...new Set(v)];
  };
  if (!Array.isArray(rs.rules)) bad("rules", "must be a list");
  for (const [i, r] of rs.rules.entries()) {
    const w = isObj(r) && typeof r.id === "string" ? `rule ${r.id}` : `rules[${i}]`;
    keys(r, ["id", "effect", "actions", "resourceTypes", "when", "window", "source"], w);
    if (typeof r.id !== "string" || !RULE_ID.test(r.id)) bad(w, "id is not valid");
    addId(r.id, w);
    if (r.effect !== "permit" && r.effect !== "forbid") bad(w, "effect must be permit or forbid");
    const when = r.when === undefined ? { op: "true" } : r.when;
    expr(when, `${w} when`);
    const cond = r.window === undefined ? when : { op: "and", args: [when, windowExpr(r.window, `${w} window`)] };
    rules.push({
      id: r.id, effect: r.effect, cond, source: r.source,
      actions: scope(r.actions, actions, `${w} actions`),
      resourceTypes: scope(r.resourceTypes, resourceTypes, `${w} resourceTypes`),
    });
  }
  if (rs.machines !== undefined && !Array.isArray(rs.machines)) bad("machines", "must be a list");
  for (const [i, m] of (rs.machines ?? []).entries()) {
    const w = `machines[${i}]`;
    keys(m, ["id", "action", "resourceType", "state", "to", "transitions", "source"], w);
    if (typeof m.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(m.id)) bad(w, "id is not valid");
    addId(`machine:${m.id}`, w);
    if (types.get(m.state) !== "string" || types.get(m.to) !== "string") bad(w, "state and to must be declared text attributes");
    if (!Array.isArray(m.transitions) || !m.transitions.length) bad(w, "needs at least one transition");
    const args = m.transitions.map((t, j) => {
      const tw = `${w}.transitions[${j}]`;
      keys(t, ["from", "to", "when"], tw);
      if (!goodString(t.from) || !goodString(t.to)) bad(tw, "from and to must be text");
      if (t.when !== undefined) expr(t.when, `${tw} when`);
      return {
        op: "and",
        args: [
          { op: "eq", left: { attr: m.state }, right: { lit: t.from } },
          { op: "eq", left: { attr: m.to }, right: { lit: t.to } },
          ...(t.when ? [t.when] : []),
        ],
      };
    });
    rules.push({
      id: `machine:${m.id}`, effect: "forbid", cond: { op: "not", arg: { op: "or", args } }, source: m.source,
      actions: scope([m.action], actions, w), resourceTypes: scope([m.resourceType], resourceTypes, w),
    });
  }
  return { name: rs.name ?? "", version: rs.version ?? 0, actions, resourceTypes, types, base, history, derived, rules };
}
export { MAX, TS_MAX, numeric };

// Reads rule-set text. JSON.parse keeps the last of two equal keys in silence, so repeated keys are looked for first.
export function parseRuleSet(text) {
  const value = JSON.parse(text);
  const open = [];
  for (const [tok] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/g)) {
    if (tok === "{" || tok === "[") open.push(new Set());
    else if (tok === "}" || tok === "]") open.pop();
    else if (tok.endsWith(":")) {
      const k = JSON.parse(tok.replace(/\s*:$/, ""));
      if (open.at(-1).has(k)) throw new RuleSetError("rule set", `the key "${k}" is given twice in one object`);
      open.at(-1).add(k);
    }
  }
  return value;
}
