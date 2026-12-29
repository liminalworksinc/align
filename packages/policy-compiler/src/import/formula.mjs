// Conditions built by the importers. Every formula here is two-valued: each comparison carries a `has` guard, so it is
// never unknown, and "does not hold" always means "false or an error in the source engine". An importer therefore keeps
// two formulas per source condition: one for "is true" and one for "is false". When neither holds, the source engine
// reports an error.
import { goodString, MAX } from "../model.mjs";

export class Refuse extends Error {
  constructor(reason, where) {
    super(reason);
    this.reason = reason;
    this.where = where;
  }
}
export const T = { op: "true" };
export const F = { op: "false" };
const LIMIT = 6000;
const sizes = new WeakMap([[T, 1], [F, 1]]);
const keys = new WeakMap();
export const size = (e) => sizes.get(e) ?? 1;
export const key = (e) => {
  let k = keys.get(e);
  if (k === undefined) keys.set(e, (k = JSON.stringify(e)));
  return k;
};
function many(op, args, unit, zero) {
  const seen = new Set();
  const out = [];
  for (const a of args.flat())
    for (const x of a.op === op ? a.args : [a]) {
      if (x === zero || x.op === zero.op) return zero;
      if (x.op === unit.op || seen.has(key(x))) continue;
      seen.add(key(x));
      out.push(x);
    }
  for (const x of out) if (x.op === "not" && seen.has(key(x.arg))) return zero;
  if (!out.length) return unit;
  if (out.length === 1) return out[0];
  // a and (a or b) is a; a or (a and b) is a. Common in guards, so worth folding.
  const inner = op === "and" ? "or" : "and";
  const kept = out.filter((x) => x.op !== inner || !x.args.some((y) => seen.has(key(y))));
  if (kept.length === 1) return kept[0];
  const e = { op, args: kept };
  const n = kept.reduce((s, x) => s + size(x), 1);
  if (n > LIMIT) throw new Refuse(`the condition grows past ${LIMIT} terms when written without errors`);
  sizes.set(e, n);
  return e;
}
export const and = (...args) => many("and", args, T, F);
export const or = (...args) => many("or", args, F, T);
// Safe because formulas are never unknown.
export function not(e) {
  if (e.op === "true") return F;
  if (e.op === "false") return T;
  if (e.op === "not") return e.arg;
  const n = { op: "not", arg: e };
  sizes.set(n, size(e) + 1);
  return n;
}

// --- Text that the core language cannot hold ---
// U+0000 and U+FFFD are not allowed in the core language. They are written with the private characters U+E000 to U+E003,
// which are themselves always written that way. Each code is U+E000 and two characters from U+E001 to U+E003, so one text
// starts with, ends with or contains another exactly when their coded forms do.
const CODED = ["\u0000", "\uFFFD", "\uE000", "\uE001", "\uE002", "\uE003"];
const code = (c) => {
  const i = CODED.indexOf(c);
  return `\uE000${String.fromCharCode(0xe001 + Math.floor(i / 3), 0xe001 + (i % 3))}`;
};
export const enc = (s) => (/[\u0000\uFFFD\uE000-\uE003]/.test(s) ? s.replace(/[\u0000\uFFFD\uE000-\uE003]/g, code) : s);

// --- Attributes ---
// The importer asks for the value of a source term in one form ("kind"). Each (term, kind) pair becomes one declared
// attribute, and the map says how the request adapter fills it.
// One text for each term. JSON alone would drop the fields of a record, which are a Map, and join two different terms.
export const termKey = (t) => JSON.stringify(t, (_, v) => (typeof v === "bigint" ? { $: `${v}` } : v instanceof Map ? { $map: [...v] } : typeof v === "number" && !Number.isFinite(v) ? { $: String(v) } : v));
const CORE = { string: "string", text: "string", type: "string", ip: "string", kind: "string", bool: "bool", set: "set", in: "set", entities: "set", networks: "set" };
export class Attributes {
  constructor(names) {
    this.names = names; // term -> {ns, base}
    this.byKey = new Map();
    this.taken = new Map();
  }
  get(term, kind, { exact = false, core = CORE[kind] ?? "int" } = {}) {
    const k = termKey([term, kind]);
    let a = this.byKey.get(k);
    if (!a) {
      const { ns, base } = this.names(term, kind);
      const clean = base.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^(?=\d)/, "_").slice(0, 80) || "value";
      let name = `${ns}.${clean}`;
      if (this.taken.has(name) || (name === "context.now" && core !== "timestamp")) name = `${ns}.${clean}_${kind.replace(/\W+/g, "_")}`;
      for (let i = 2; this.taken.has(name); i++) name = `${ns}.${clean}_${kind.replace(/\W+/g, "_")}_${i}`;
      a = { name, term, kind, core, exact: false };
      this.taken.set(name, a);
      this.byKey.set(k, a);
    }
    if (exact) a.exact = true;
    return a.name;
  }
  // Drop attributes no rule reads, so that the request holds only what matters.
  used(rules) {
    const seen = new Set();
    const walk = (e) => {
      if (Array.isArray(e)) e.forEach(walk);
      else if (e && typeof e === "object") {
        if (typeof e.attr === "string") seen.add(e.attr);
        Object.values(e).forEach(walk);
      }
    };
    walk(rules.map((r) => r.when ?? null));
    return [...this.taken.values()].filter((a) => seen.has(a.name));
  }
}
export const has = (a) => ({ op: "has", attr: a });
export const lit = (v) => {
  if (typeof v === "bigint") {
    if (v >= BigInt(MAX) || v <= -BigInt(MAX)) throw new Refuse(`the number ${v} is outside the range this language can hold`);
    v = Number(v);
  }
  if (typeof v === "string") {
    if (!v.isWellFormed()) throw new Refuse("text with a broken character");
    v = enc(v);
    if (!goodString(v)) throw new Refuse("text with a character this language cannot hold");
  }
  return { lit: v };
};
export const cmp = (op, a, v) => and(has(a), { op, left: { attr: a }, right: lit(v) });
export const cmp2 = (op, a, b) => and(has(a), has(b), { op, left: { attr: a }, right: { attr: b } });
export const inList = (a, list) => {
  const l = [...new Set(list.map((x) => lit(x).lit))].sort();
  if (!l.length) return F;
  return and(has(a), l.length === 1 ? { op: "eq", left: { attr: a }, right: { lit: l[0] } } : { op: "in", left: { attr: a }, right: { lits: l } });
};
const lits = (list) => ({ lits: [...new Set(list.map((x) => lit(x).lit))].sort() });
export const member = (v, a) => and(has(a), { op: "in", left: lit(v), right: { attr: a } });
export const member2 = (x, a) => and(has(x), has(a), { op: "in", left: { attr: x }, right: { attr: a } });
export const overlaps = (a, list) => (list.length ? (list.length === 1 ? member(list[0], a) : and(has(a), { op: "overlaps", left: { attr: a }, right: lits(list) })) : F);
export const overlaps2 = (a, b) => and(has(a), has(b), { op: "overlaps", left: { attr: a }, right: { attr: b } });
export const holdsAll = (a, list) => (list.length ? (list.length === 1 ? member(list[0], a) : and(has(a), { op: "subset", left: lits(list), right: { attr: a } })) : has(a));
export const within = (a, list) => (list.length ? and(has(a), { op: "subset", left: { attr: a }, right: lits(list) }) : empty(a));
export const subset2 = (a, b) => and(has(a), has(b), { op: "subset", left: { attr: a }, right: { attr: b } });
export const empty = (a) => and(has(a), { op: "subset", left: { attr: a }, right: { lits: ["x"] } }, not({ op: "in", left: { lit: "x" }, right: { attr: a } }));
export const text = (op, a, v) => (v === "" ? has(a) : and(has(a), { op, left: { attr: a }, right: lit(v) }));

// Which attributes make this condition unknown when they are missing, whatever else holds.
const STRICT = new Set(["eq", "ne", "lt", "le", "gt", "ge", "in", "subset", "overlaps", "startsWith", "endsWith", "contains"]);
const needs = (e) => (STRICT.has(e.op) ? [e.left.attr, e.right.attr].filter(Boolean) : e.op === "not" ? needs(e.arg) : []);
// In a permit rule, unknown and false both mean "does not fire", so a `has` beside a comparison of the same attribute
// says nothing. Removing it gives the sentence a person would write. Never used on forbid rules, where unknown fires.
// Once guards are gone, a missing attribute makes "x or not x" unknown, so the result is put together here without the
// folding that and() and or() do: that would turn it into true, a permit nobody wrote.
const plainJoin = (op, list) => {
  const all = new Map(list.flatMap((x) => (x.op === op ? x.args : [x])).map((x) => [key(x), x]));
  return all.size === 1 ? [...all.values()][0] : { op, args: [...all.values()] };
};
export function tidyPermit(e) {
  if (e.op === "or") return plainJoin("or", e.args.map(tidyPermit));
  if (e.op !== "and") return e;
  const args = e.args.map(tidyPermit);
  const covered = new Set(args.flatMap(needs));
  return plainJoin("and", args.filter((a) => a.op !== "has" || !covered.has(a.attr)));
}

// Drops what the rest of the condition already settles: inside "a and (...)" a is true, inside "a or (...)" it is false.
// Safe because formulas are never unknown, and a guard that is dropped still stands beside the part it guarded.
export function settle(e, known = new Map()) {
  const k = known.get(key(e));
  if (k !== undefined) return k ? T : F;
  if (e.op === "not") return not(settle(e.arg, known));
  if (e.op !== "and" && e.op !== "or") return e;
  const say = e.op === "and";
  const simple = (x) => (x.op !== "and" && x.op !== "or" && !(x.op === "not" && (x.arg.op === "and" || x.arg.op === "or")));
  // Guards first, so that a comparison never settles the guard it needs.
  const inside = new Map(known);
  const first = [];
  for (const x of e.args.filter(simple).sort((a, b) => (b.op === "has") - (a.op === "has"))) {
    const y = settle(x, inside);
    first.push(y);
    if (y.op === "true" || y.op === "false") continue;
    if (y.op === "not") inside.set(key(y.arg), !say);
    else inside.set(key(y), say);
  }
  const rest = e.args.filter((x) => !simple(x)).map((x) => settle(x, inside));
  return say ? and(first, rest) : or(first, rest);
}
function shorten(e) {
  for (let i = 0; i < 4; i++) {
    const n = settle(e);
    if (key(n) === key(e)) break;
    e = n;
  }
  return e;
}

// Joins a condition to a rule in its shortest form.
export const rule = (id, effect, actions, resourceTypes, condition, source) => {
  const short = shorten(condition);
  const when = effect === "permit" ? tidyPermit(short) : short;
  return { id, effect, actions, resourceTypes, ...(when.op === "true" ? {} : { when }), source };
};
const RULE_ID = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
export class Ids {
  constructor() {
    this.used = new Set();
  }
  take(wanted, fallback) {
    let id = typeof wanted === "string" && RULE_ID.test(wanted) && !wanted.startsWith("machine:") ? wanted : fallback;
    for (let i = 2; this.used.has(id); i++) id = `${fallback}-${i}`;
    this.used.add(id);
    return id;
  }
}
