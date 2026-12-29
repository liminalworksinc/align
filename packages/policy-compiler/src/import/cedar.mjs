// Cedar policies to a rule set. Cedar skips a policy, a forbid too, when its condition fails (a missing attribute, a wrong
// type, a number out of range), and it reads && and || from left to right. So each condition is worked out twice: when it
// is true and when it is false. An error is neither, and only "true" fires the rule.
import { and, Attributes, cmp, cmp2, empty, enc, F, has, holdsAll, Ids, inList, member, member2, not, or, overlaps, overlaps2, Refuse, rule, subset2, T, termKey, text, within } from "./formula.mjs";
import { MAX } from "../model.mjs";
import { call, canon, elemText, Entities, evalTerm, fromJson, FUNCTIONS, halves, ip, ipBits, kindOf, LINKS, parseJson, present, readUid, RESULT, rec, set, uidText } from "./cedar-values.mjs";
import { cedar, fields, mismatch, readSchema } from "./cedar-schema.mjs";

const OTHER = "(other)";
const LOOP4 = ipBits(ip("127.0.0.0/8"));
const LOOP6 = ipBits(ip("::1"));
const MULTI4 = ipBits(ip("224.0.0.0/4"));
const MULTI6 = ipBits(ip("ff00::/8"));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// --- Source text to separate policies, each with its place ---
export function split(source) {
  const out = [];
  let start = -1;
  let line = 1;
  let first = 1;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\n") line++;
    else if (c === "/" && source[i + 1] === "/") {
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
    } else if (!/\s/.test(c)) {
      if (start < 0) [start, first] = [i, line];
      if (c === '"') {
        for (i++; i < source.length && source[i] !== '"'; i++) {
          if (source[i] === "\\") i++;
          if (source[i] === "\n") line++;
        }
      } else if (c === ";") {
        out.push({ text: source.slice(start, i + 1), line: first });
        start = -1;
      }
    }
  }
  if (start >= 0) out.push({ text: source.slice(start), line: first });
  return out;
}
// Cedar's parser gives JavaScript numbers, which round above 2^53. Those literals are swapped for small stand-ins first.
export function toJson(chunk) {
  const template = /\?(principal|resource)/.test(chunk.replace(/"(?:[^"\\]|\\.)*"|\/\/.*/g, ""));
  const parse = (t) => (template ? cedar.templateToJson(t) : cedar.policyToJson(t));
  let r = parse(chunk);
  if (r.type !== "success") throw new Refuse(`does not load in Cedar: ${(r.errors ?? []).map((e) => e.message).join("; ").slice(0, 200)}`);
  const big = new Map();
  let next = 7000000000000000n;
  const swapped = chunk.replace(/"(?:[^"\\]|\\.)*"|\/\/.*|[A-Za-z_][A-Za-z0-9_]*|\d+/g, (m) => {
    if (!/^\d/.test(m)) return m;
    const n = BigInt(m);
    if (n < 7000000000000000n) return m;
    big.set(next, n);
    return `${next++}`;
  });
  if (big.size) {
    r = parse(swapped);
    if (r.type !== "success") throw new Refuse("a number this importer cannot read");
  }
  return { template, json: walkNumbers(r.json, big) };
}
const walkNumbers = (v, big) => {
  if (typeof v === "number") {
    const n = BigInt(v);
    const a = n < 0n ? -n : n;
    return big.has(a) ? (n < 0n ? -big.get(a) : big.get(a)) : n;
  }
  if (Array.isArray(v)) return v.map((x) => walkNumbers(x, big));
  return isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walkNumbers(x, big)])) : v;
};

const METHODS = { lessThan: "lt", lessThanOrEqual: "le", greaterThan: "gt", greaterThanOrEqual: "ge" };
const ORDER = { "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };
const compare = { lt: (a, b) => a < b, le: (a, b) => a <= b, gt: (a, b) => a > b, ge: (a, b) => a >= b };
const num = (v) => (typeof v === "bigint" ? v : v.v);
const NUMERIC = ["Long", "datetime", "duration"];
const FORM = { String: "string", Bool: "bool", Set: "set" };
const formOf = (kind) => FORM[kind] ?? (["Long", "decimal", "datetime", "duration"].includes(kind) ? kind : "text");
const isConst = (v) => v.value !== undefined;
const NEITHER = { t: F, f: F };
const konst = (value) => ({ value });

function names(term, kind) {
  if (term.template) return { ns: term.slot === "?principal" ? "principal" : "resource", base: `links_${term.template}` };
  const at = (t) => {
    if (t.var === "action") return { ns: "context", path: ["action"] };
    if (t.var) return { ns: t.var, path: [] };
    if (t.value !== undefined) return { ns: "context", path: kindOf(t.value) === "Entity" ? [t.value.type, t.value.id] : [] };
    if (t.get !== undefined) return ((p) => ({ ns: p.ns, path: [...p.path, t.get] }))(at(t.of));
    if (t.tag) return ((p) => ({ ns: p.ns, path: [...p.path, "tag", ...(isConst(t.tag) ? [t.tag.value] : at(t.tag).path)] }))(at(t.of));
    const parts = (t.args ?? t.set ?? t.record.map(([, x]) => x)).filter((x) => !isConst(x));
    const word = { "+": "plus", "-": "minus", "*": "times" }[t.fn] ?? t.fn ?? (t.set ? "set" : "record");
    return parts.length ? ((p) => ({ ns: p.ns, path: [...p.path, word] }))(at(parts[0])) : { ns: "context", path: [word] };
  };
  const { ns, path } = at(term);
  const root = path.length ? null : { text: "uid", in: "member_of", type: "type" }[kind];
  return { ns, base: root ?? (path.join("_") || "value") };
}

class Reader {
  constructor(schema) {
    this.schema = schema;
    this.attributes = new Attributes(names);
    if (schema) {
      const list = (k) => [...new Set([...schema.actions.values()].flatMap((a) => a[k]))].map((name) => ({ type: "Entity", name }));
      this.roots = {
        principal: list("principals"), resource: list("resources"), context: [...schema.actions.values()].map((a) => a.context),
        action: [...new Set([...schema.actions.values()].map((a) => a.uid.type))].map((name) => ({ type: "Entity", name })),
      };
    }
  }
  attr(term, kind, exact) {
    return this.attributes.get(term, kind, { exact });
  }
  // The types a term can have, or null when nothing is known. An empty list: this term always fails.
  types(term) {
    if (isConst(term)) {
      const k = kindOf(term.value);
      return [k === "Entity" ? { type: k, name: term.value.type } : k === "Set" || k === "Record" ? { type: k, open: true } : { type: k }];
    }
    if (term.fn) return [{ type: RESULT[term.fn] }];
    if (term.set) return [{ type: "Set", open: true }];
    if (term.record) return [{ type: "Record", open: true }];
    if (term.var && !this.schema) return [term.var === "context" ? { type: "Record", open: true } : { type: "Entity" }];
    if (term.var) return this.roots[term.var];
    const of = this.types(term.of);
    if (!of) return null;
    const found = [];
    for (const t of of) {
      if (t.type === "Record" && term.get !== undefined) {
        if (t.open || !t.attributes) return null;
        if (Object.hasOwn(t.attributes, term.get)) found.push(t.attributes[term.get]);
      } else if (t.type === "Entity") {
        if (!this.schema || !t.name) return null;
        const d = this.schema.entityTypes.get(t.name);
        const x = term.tag ? d?.tags : d && Object.hasOwn(d.shape.attributes, term.get) ? d.shape.attributes[term.get] : undefined;
        if (x) found.push(x);
      }
    }
    return found;
  }
  kinds(term) {
    const t = this.types(term);
    return t && [...new Set(t.map((x) => x.type))];
  }
  can(term, kind) {
    const k = this.kinds(term);
    return !k || k.includes(kind);
  }
  // Holds when the term gives a value and not an error.
  ok(term) {
    if (isConst(term) || term.var) return T;
    if (term.set) return and(term.set.map((x) => this.ok(x)));
    if (term.record) return and(term.record.map(([, x]) => this.ok(x)));
    const k = this.kinds(term);
    if (k && !k.length) return F;
    return has(this.attr(term, k?.length === 1 ? formOf(k[0]) : "text"));
  }
  // Holds when the term gives a value of this kind.
  is(term, kind) {
    const k = this.kinds(term);
    if (k && !k.includes(kind)) return F;
    if (k?.length === 1) return this.ok(term);
    if (kind === "Entity") return has(this.attr(term, "type"));
    if (kind === "Record") return cmp("eq", this.attr(term, "kind"), "Record");
    return has(this.attr(term, kind === "ipaddr" ? "ip" : formOf(kind)));
  }

  // --- Values: a list of choices {g, v}, at most one of which applies. None applying is an error. ---
  val(e) {
    const [op] = Object.keys(e);
    const x = e[op];
    const each = (list, f) => {
      let out = [{ g: T, v: [] }];
      for (const item of list) {
        const next = [];
        for (const a of out)
          for (const b of this.val(item)) {
            const g = and(a.g, b.g);
            if (g !== F) next.push({ g, v: [...a.v, b.v] });
          }
        if (next.length > 256) throw new Refuse("too many separate cases in one expression");
        out = next;
      }
      return out.map((a) => ({ g: a.g, v: f(a.v) })).filter((a) => a.v !== undefined);
    };
    switch (op) {
      case "Value": return [{ g: T, v: konst(fromJson(x)) }];
      case "Var": return [{ g: T, v: { var: x } }];
      case "Unknown": case "Slot": throw new Refuse(`${op} in a condition`);
      case "if-then-else": {
        const c = this.bool(x.if);
        return [...this.val(x.then).map((a) => ({ ...a, g: and(c.t, a.g) })), ...this.val(x.else).map((a) => ({ ...a, g: and(c.f, a.g) }))].filter((a) => a.g !== F);
      }
      case ".": return each([x.left], ([o]) => this.get(o, x.attr)).flatMap((a) => (a.v.split ? { g: and(a.g, a.v.g), v: a.v.split } : a));
      case "getTag": return each([x.left, x.right], ([o, k]) => {
        if (!this.can(o, "Entity") || !this.can(k, "String")) return undefined;
        const t = { tag: k, of: o };
        return this.types(t)?.length === 0 ? undefined : t;
      });
      case "Set": return each(x, (v) => (v.every(isConst) ? konst(set(v.map((y) => y.value))) : { set: v }));
      case "Record": {
        const k = Object.keys(x);
        return each(Object.values(x), (v) => (v.every(isConst) ? konst(rec(v.map((y, i) => [k[i], y.value]))) : { record: v.map((y, i) => [k[i], y]) }));
      }
      case "neg": return each([x.arg], (v) => this.fn("neg", v));
      case "+": case "-": case "*": return each([x.left, x.right], (v) => this.fn(op, v));
      default:
        if (Object.hasOwn(FUNCTIONS, op) && Array.isArray(x)) return each(x, (v) => this.fn(op, v));
        return ((b) => [{ g: b.t, v: konst(true) }, { g: b.f, v: konst(false) }].filter((a) => a.g !== F))(this.bool(e));
    }
  }
  fn(name, args) {
    const kinds = FUNCTIONS[name][0];
    if (args.length !== kinds.length || !args.every((a, i) => this.can(a, kinds[i]))) return undefined;
    if (args.every(isConst)) {
      const v = call(name, args.map((a) => a.value));
      return v === undefined ? undefined : konst(v);
    }
    return { fn: name, args };
  }
  get(o, name) {
    if (o.record) {
      const f = o.record.find(([k]) => k === name);
      return f && { split: f[1], g: this.ok(o) };
    }
    if (isConst(o) && kindOf(o.value) !== "Entity") {
      const v = kindOf(o.value) === "Record" ? o.value.m.get(name) : undefined;
      return v === undefined ? undefined : konst(v);
    }
    const t = { get: name, of: o };
    return this.types(t)?.length === 0 || !(this.can(o, "Entity") || this.can(o, "Record")) ? undefined : t;
  }

  // --- Conditions: t holds when it is true, f when it is false. Neither: an error. ---
  bool(e) {
    const [op] = Object.keys(e);
    const x = e[op];
    const pairs = (list, f) => {
      const t = [];
      const no = [];
      const walk = (i, g, v) => {
        if (g === F) return;
        if (i === list.length) {
          const r = f(...v);
          if (!r) return;
          t.push(and(g, r.t));
          no.push(and(g, r.f));
          return;
        }
        for (const a of this.val(list[i])) walk(i + 1, and(g, a.g), [...v, a.v]);
      };
      walk(0, T, []);
      return { t: or(t), f: or(no) };
    };
    const yes = (b) => (b ? { t: T, f: F } : { t: F, f: T });
    switch (op) {
      case "&&": {
        const a = this.bool(x.left);
        if (a.t === F) return a;
        const b = this.bool(x.right);
        return { t: and(a.t, b.t), f: or(a.f, and(a.t, b.f)) };
      }
      case "||": {
        const a = this.bool(x.left);
        if (a.f === F) return a;
        const b = this.bool(x.right);
        return { t: or(a.t, and(a.f, b.t)), f: and(a.f, b.f) };
      }
      case "!": return (({ t, f }) => ({ t: f, f: t }))(this.bool(x.arg));
      case "if-then-else": {
        const c = this.bool(x.if);
        const a = c.t === F ? yes(false) : this.bool(x.then);
        const b = c.f === F ? yes(false) : this.bool(x.else);
        return { t: or(and(c.t, a.t), and(c.f, b.t)), f: or(and(c.t, a.f), and(c.f, b.f)) };
      }
      case "==": case "!=":
        return pairs([x.left, x.right], (a, b) => {
          const t = this.equal(a, b);
          const f = and(this.ok(a), this.ok(b), not(t));
          return op === "==" ? { t, f } : { t: f, f: t };
        });
      case "<": case "<=": case ">": case ">=": return pairs([x.left, x.right], (a, b) => this.order(ORDER[op], a, b, NUMERIC));
      case "has": {
        const path = Array.isArray(x.attr) ? x.attr : [x.attr];
        const steps = path.map((k, i) => this.has(path.slice(0, i).reduce((l, a) => ({ ".": { left: l, attr: a } }), x.left), k, pairs));
        return steps.reduceRight((b, a) => ({ t: and(a.t, b.t), f: or(a.f, and(a.t, b.f)) }));
      }
      case "hasTag":
        return pairs([x.left, x.right], (o, k) => {
          if (!this.can(o, "Entity") || !this.can(k, "String")) return undefined;
          const t = this.ok({ tag: k, of: o });
          return { t, f: and(this.is(o, "Entity"), isConst(k) ? T : this.is(k, "String"), not(t)) };
        });
      case "is":
        return ((a) => {
          if (!x.in) return a;
          const b = this.bool({ in: { left: x.left, right: x.in } });
          return { t: and(a.t, b.t), f: or(a.f, and(a.t, b.f)) };
        })(pairs([x.left], (o) => this.isType(o, x.entity_type)));
      case "in": return pairs([x.left, x.right], (a, b) => this.inside(a, b));
      case "like": return pairs([x.left], (a) => this.like(a, x.pattern));
      case "contains": return pairs([x.left, x.right], (s, y) => this.contains(s, y));
      case "containsAll": case "containsAny": return pairs([x.left, x.right], (a, b) => this.sets(op, a, b));
      case "isEmpty":
        return pairs([x.arg], (s) => {
          if (!this.can(s, "Set")) return undefined;
          if (isConst(s)) return yes(s.value.items.length === 0);
          if (s.set) return { t: F, f: this.ok(s) };
          const a = this.attr(s, "set");
          const t = empty(a);
          return { t, f: and(has(a), not(t)) };
        });
      case "isIpv4": case "isIpv6": case "isLoopback": case "isMulticast": return x.length === 1 ? pairs(x, (a) => this.ip(op, a)) : NEITHER;
      case "isInRange":
        // Any number of ranges: true when one of them holds the address. Every one is read first, and one bad one is an error.
        return x.length < 2 ? NEITHER : pairs(x, (a, ...list) => {
          const each = list.map((b) => this.ip(op, a, b));
          if (each.includes(undefined)) return undefined;
          const good = each.map((r) => or(r.t, r.f));
          return { t: and(good, or(each.map((r) => r.t))), f: and(each.map((r) => r.f)) };
        });
      default:
        // Cedar loads a call with the wrong number of arguments and reports the error when it runs.
        if (Object.hasOwn(METHODS, op) && Array.isArray(x)) return x.length !== 2 ? NEITHER : pairs(x, (a, b) => this.order(METHODS[op], a, b, ["decimal"]));
        if (!["Value", "Var", ".", "getTag", "Set", "Record", "neg", "+", "-", "*"].includes(op) && !Object.hasOwn(FUNCTIONS, op)) throw new Refuse(`the function "${op}" is not known here`);
        return pairs([e], (v) => {
          if (isConst(v)) return typeof v.value === "boolean" ? yes(v.value) : undefined;
          if (!this.can(v, "Bool")) return undefined;
          const a = this.attr(v, "bool");
          return { t: cmp("eq", a, true), f: cmp("eq", a, false) };
        });
    }
  }
  has(left, name, pairs) {
    return pairs([left], (o) => {
      if (o.record) return o.record.some(([k]) => k === name) ? { t: this.ok(o), f: F } : { t: F, f: this.ok(o) };
      if (isConst(o) && kindOf(o.value) !== "Entity") return kindOf(o.value) === "Record" ? (o.value.m.has(name) ? { t: T, f: F } : { t: F, f: T }) : undefined;
      if (!this.can(o, "Entity") && !this.can(o, "Record")) return undefined;
      const t = this.ok({ get: name, of: o });
      const k = this.kinds(o);
      const thing = k?.every((y) => y === "Entity" || y === "Record") ? this.ok(o) : inList(this.attr(o, "kind"), ["Entity", "Record"]);
      return { t, f: and(thing, not(t)) };
    });
  }
  isType(o, type) {
    const known = this.types(o);
    if (!this.can(o, "Entity")) return undefined;
    const entity = this.is(o, "Entity");
    if (known?.length && known.every((t) => t.type === "Entity" && t.name)) {
      if (known.every((t) => t.name === type)) return { t: entity, f: F };
      if (known.every((t) => t.name !== type)) return { t: F, f: entity };
    }
    const t = cmp("eq", this.attr(o, "type"), type);
    return { t, f: and(entity, not(t)) };
  }
  equal(a, b) {
    if (isConst(a) && isConst(b)) return canon(a.value) === canon(b.value) ? T : F;
    if (isConst(a)) return this.equal(b, a);
    const parts = (v) => v.record ?? (isConst(v) && kindOf(v.value) === "Record" ? [...v.value.m].map(([k, y]) => [k, konst(y)]) : null);
    if (a.record && parts(b)) {
      const other = new Map(parts(b));
      if (other.size !== a.record.length || !a.record.every(([k]) => other.has(k))) return F;
      return and(a.record.map(([k, y]) => this.equal(y, other.get(k))));
    }
    if (isConst(b)) {
      const k = kindOf(b.value);
      if (!this.can(a, k)) return F;
      const form = formOf(k);
      const v = b.value;
      if (form === "string" || form === "bool") return cmp("eq", this.attr(a, form), v);
      if (form !== "text" && form !== "set" && num(v) < 9007199254740991n && num(v) > -9007199254740991n) return cmp("eq", this.attr(a, form), num(v));
      return cmp("eq", this.attr(a, "text"), elemText(v));
    }
    if (canon2(a) === canon2(b)) return this.ok(a);
    const [ka, kb] = [this.kinds(a), this.kinds(b)];
    if (ka && kb && !ka.some((k) => kb.includes(k))) return F;
    const form = ka?.length === 1 && kb?.length === 1 && ka[0] === "String" ? "string" : "text";
    return cmp2("eq", this.attr(a, form), this.attr(b, form));
  }
  order(op, a, b, kinds) {
    const t = [];
    const f = [];
    for (const k of kinds) {
      if (!this.can(a, k) || !this.can(b, k)) continue;
      let yes;
      let both;
      if (isConst(a) && isConst(b)) [yes, both] = [compare[op](num(a.value), num(b.value)) ? T : F, T];
      else if (isConst(b)) [yes, both] = [this.against(op, a, k, num(b.value)), this.is(a, k)];
      else if (isConst(a)) [yes, both] = [this.against({ lt: "gt", le: "ge", gt: "lt", ge: "le" }[op], b, k, num(a.value)), this.is(b, k)];
      else [yes, both] = [cmp2(op, this.attr(a, k, true), this.attr(b, k, true)), and(this.is(a, k), this.is(b, k))];
      t.push(yes);
      f.push(and(both, not(yes)));
    }
    return { t: or(t), f: or(f) };
  }
  // A number past the range of the core language is compared in two halves.
  against(op, a, k, n) {
    if (n < BigInt(MAX) && n > -BigInt(MAX)) return cmp(op, this.attr(a, k), n);
    const [high, low] = halves(n);
    const [h, l] = [this.attr(a, `${k} high`), this.attr(a, `${k} low`)];
    return or(cmp(op[0] + "t", h, high), and(cmp("eq", h, high), cmp(op, l, low)));
  }
  inside(a, b) {
    if (!this.can(a, "Entity")) return undefined;
    const left = this.is(a, "Entity");
    const above = () => this.attr(a, "in");
    if (isConst(b)) {
      const v = b.value;
      const list = kindOf(v) === "Entity" ? [v] : kindOf(v) === "Set" ? v.items : null;
      if (!list || !list.every((x) => kindOf(x) === "Entity")) return undefined;
      const t = isConst(a) && list.some((x) => canon(x) === canon(a.value)) ? T : list.length ? overlaps(above(), list.map(elemText)) : F;
      return { t, f: and(left, not(t)) };
    }
    if (b.set) {
      const each = b.set.map((x) => (this.can(x, "Entity") ? this.inside(a, x) : null));
      if (each.includes(null)) return undefined;
      const t = or(each.map((x) => x.t));
      const all = and(left, b.set.map((x) => (isConst(x) ? T : this.is(x, "Entity"))));
      return { t: and(all, t), f: and(all, not(t)) };
    }
    const t = [];
    const good = [];
    if (this.can(b, "Entity")) {
      t.push(canon2(a) === canon2(b) ? this.is(a, "Entity") : and(this.is(b, "Entity"), member2(this.attr(b, "text"), above())));
      good.push(this.is(b, "Entity"));
    }
    if (this.can(b, "Set")) {
      t.push(overlaps2(above(), this.attr(b, "entities")));
      good.push(has(this.attr(b, "entities")));
    }
    if (!t.length) return undefined;
    return { t: or(t), f: and(left, or(good), not(or(t))) };
  }
  contains(s, y) {
    if (!this.can(s, "Set")) return undefined;
    if (isConst(s) && isConst(y)) return s.value.keys.has(canon(y.value)) ? { t: T, f: F } : { t: F, f: T };
    if (isConst(s) || s.set) {
      const list = isConst(s) ? s.value.items.map(konst) : s.set;
      const words = list.filter((x) => isConst(x) && typeof x.value === "string");
      const t = or(words.length > 1 && !isConst(y) ? [this.can(y, "String") ? inList(this.attr(y, "string"), words.map((x) => x.value)) : F, ...list.filter((x) => !words.includes(x)).map((x) => this.equal(x, y))] : list.map((x) => this.equal(x, y)));
      const good = and(this.ok(s), this.ok(y));
      return { t: and(good, t), f: and(good, not(t)) };
    }
    const a = this.attr(s, "set");
    const t = isConst(y) ? member(elemText(y.value), a) : member2(this.attr(y, "text"), a);
    return { t, f: and(has(a), this.ok(y), not(t)) };
  }
  sets(op, a, b) {
    if (!this.can(a, "Set") || !this.can(b, "Set")) return undefined;
    const all = op === "containsAll";
    const words = (v) => v.value.items.map(elemText);
    let t;
    if (isConst(a) && isConst(b)) {
      const r = b.value.items.map((x) => a.value.keys.has(canon(x)));
      t = (all ? r.every(Boolean) : r.some(Boolean)) ? T : F;
    } else if (isConst(b)) t = (all ? holdsAll : overlaps)(this.attr(a, "set"), words(b));
    else if (isConst(a)) t = (all ? within : overlaps)(this.attr(b, "set"), words(a));
    else t = all ? subset2(this.attr(b, "set"), this.attr(a, "set")) : overlaps2(this.attr(a, "set"), this.attr(b, "set"));
    return { t, f: and([a, b].filter((v) => !isConst(v)).map((v) => has(this.attr(v, "set"))), not(t)) };
  }
  like(a, pattern) {
    if (!this.can(a, "String")) return undefined;
    // Neighbouring letters join; a wildcard separates two parts.
    const parts = [""];
    for (const p of pattern) if (p === "Wildcard") parts.push(""); else parts[parts.length - 1] += p.Literal;
    const middle = parts.slice(1, -1).filter((x) => x);
    const [start, end] = [parts[0], parts.at(-1)];
    if (isConst(a)) {
      const s = a.value;
      let at = start.length;
      let hit = parts.length === 1 ? s === start : s.startsWith(start);
      if (parts.length > 1 && hit) {
        for (const m of middle) {
          const i = s.indexOf(m, at);
          if (i < 0) hit = false;
          else at = i + m.length;
        }
        hit &&= s.endsWith(end) && s.length - end.length >= at;
      }
      return hit ? { t: T, f: F } : { t: F, f: T };
    }
    const s = this.attr(a, "string");
    let t;
    if (parts.length === 1) t = cmp("eq", s, start);
    else if (!middle.length) {
      // start*end: the two may not share letters, and the texts where they would are few enough to name.
      const shared = [];
      for (let n = Math.max(start.length, end.length); n < start.length + end.length; n++) {
        const k = start.length + end.length - n;
        if (start.slice(start.length - k) === end.slice(0, k)) shared.push(start + end.slice(k));
      }
      t = and(text("startsWith", s, start), text("endsWith", s, end), shared.map((x) => not(cmp("eq", s, x))));
    } else if (middle.length === 1 && !start && !end) t = text("contains", s, middle[0]);
    else {
      const list = [...(start ? [["text past", start]] : []), ...middle.map((m) => ["text after", m])];
      const last = end ? list : list.slice(0, -1);
      const rest = last.reduce((v, [fn, m]) => ({ fn, args: [v, konst(m)] }), a);
      t = end ? text("endsWith", this.attr(rest, "string"), end) : text("contains", this.attr(rest, "string"), middle.at(-1));
    }
    return { t, f: and(this.is(a, "String"), not(t)) };
  }
  ip(op, a, b) {
    if (!this.can(a, "ipaddr") || (b && !this.can(b, "ipaddr"))) return undefined;
    const starts = (...list) => {
      if (isConst(a)) return list.some((x) => ipBits(a.value).startsWith(x)) ? T : F;
      return or(list.map((x) => text("startsWith", this.attr(a, "ip"), x)));
    };
    let t;
    if (op === "isInRange") {
      if (isConst(b)) t = starts(ipBits(b.value));
      else if (isConst(a)) {
        const bits = ipBits(a.value);
        t = inList(this.attr(b, "ip"), Array.from({ length: bits.length - 1 }, (_, i) => bits.slice(0, i + 2)));
      } else t = member2(this.attr(b, "ip"), this.attr(a, "networks"));
    } else t = starts(...{ isIpv4: ["4/"], isIpv6: ["6/"], isLoopback: [LOOP4, LOOP6], isMulticast: [MULTI4, MULTI6] }[op]);
    return { t, f: and([a, b].filter((v) => v && !isConst(v)).map((v) => has(this.attr(v, "ip"))), not(t)) };
  }
}
const canon2 = termKey;

const actionName = (u) => (u.type === "Action" && /^[A-Za-z0-9_][A-Za-z0-9_ .-]*$/.test(u.id) ? u.id : enc(uidText(u.type, u.id)));

// source: Cedar text, or a Cedar JSON policy set. Gives {ruleSet, map, notes} or throws Refuse with every reason in .all.
export function importCedar(source, { schema: schemaText, name = "cedar", file = "policy.cedar" } = {}) {
  const schema = schemaText === undefined ? null : readSchema(schemaText);
  const r = new Reader(schema);
  const refused = [];
  const items = [];
  if (/^\s*\{/.test(source)) {
    const j = parseJson(source);
    const sets = j.effect ? { staticPolicies: { policy0: j } } : j;
    for (const [id, p] of Object.entries(sets.staticPolicies ?? {})) items.push({ id, place: `${file}#${id}`, read: () => ({ json: p, template: false }) });
    for (const [id, p] of Object.entries(sets.templates ?? {})) items.push({ id, place: `${file}#${id}`, read: () => ({ json: p, template: true }) });
  } else for (const [i, p] of split(source).entries()) items.push({ id: `policy${i}`, place: `${file}:${p.line}`, read: () => toJson(p.text) });

  const ids = new Ids();
  const read = [];
  for (const it of items) {
    try {
      const { json, template } = it.read();
      if (json.effect !== "permit" && json.effect !== "forbid") throw new Refuse("not a Cedar policy");
      read.push({ ...it, json, template });
    } catch (e) {
      refused.push({ refused: e.reason ?? e.message, where: it.place });
    }
  }
  // Every action and resource type that a scope can name, and one name for all the rest.
  const actions = new Map([...(schema?.actions ?? [])].map(([k, a]) => [k, actionName(a.uid)]));
  const types = new Set((r.roots?.resource ?? []).map((t) => t.name));
  for (const { json } of read) {
    if (json.action.op === "==") actions.set(uidText(json.action.entity.type, json.action.entity.id), actionName(json.action.entity));
    if (json.resource.op === "is") types.add(json.resource.entity_type);
    if (json.resource.op === "==" && json.resource.entity) types.add(json.resource.entity.type);
  }
  const above = schema && new Entities([], schema);
  const rules = [];
  for (const { id, place, json, template } of read) {
    try {
      const parts = [];
      let onActions = "*";
      let onTypes = "*";
      const links = [];
      const mine = ids.take(json.annotations?.id, /^[A-Za-z][A-Za-z0-9_.:-]{0,50}$/.test(id) ? id : `policy-${rules.length}`);
      for (const v of ["principal", "resource"]) {
        const c = json[v];
        const type = c.entity_type ?? (c.op === "==" ? c.entity?.type : undefined);
        if (type !== undefined) {
          if (v === "resource") onTypes = [enc(type)];
          else if (c.op === "is") parts.push(r.isType({ var: v }, type).t);
        }
        const inside = c.op === "is" ? c.in : c.op === "in" ? c : null;
        const slot = c.slot ?? inside?.slot;
        if (slot) links.push({ template: mine, slot, op: c.op === "==" ? "==" : "in" });
        else if (c.op === "==") parts.push(r.equal({ var: v }, konst(readUid(c.entity))));
        else if (inside) parts.push(r.inside({ var: v }, konst(readUid(inside.entity))).t);
        else if (c.op !== "All" && c.op !== "is") throw new Refuse(`a ${v} scope this importer does not know`);
      }
      const a = json.action;
      if (a.op === "==") onActions = [actions.get(uidText(a.entity.type, a.entity.id))];
      else if (a.op === "in") {
        const groups = (a.entities ?? [a.entity]).map((u) => uidText(u.type, u.id));
        if (schema) {
          onActions = [...schema.actions.keys()].filter((k) => groups.some((g) => above.ancestors(k).has(g))).map((k) => actions.get(k));
          if (!onActions.length) [onActions, parts[parts.length]] = ["*", F];
        } else parts.push(groups.length ? overlaps(r.attr({ var: "action" }, "in"), groups) : F);
      }
      if (template) {
        const s = links.map((l) => r.attributes.get(l, LINKS, { core: "set" }));
        parts.push(s.length === 2 ? overlaps2(...s) : s.length ? and(has(s[0]), not(empty(s[0]))) : F);
      }
      // Conditions are read in order, as if joined with &&; an error or a false stops the policy either way.
      for (const c of json.conditions ?? []) {
        const b = r.bool(c.body);
        parts.push(c.kind === "when" ? b.t : b.f);
      }
      rules.push(rule(mine, json.effect, onActions, onTypes, and(parts), { form: "cedar", ref: place, policy: id, ...(template ? { template: true } : {}) }));
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      refused.push({ refused: e.reason, where: place });
    }
  }
  if (refused.length) throw Object.assign(new Refuse(refused[0].refused, refused[0].where), { all: refused });
  const used = r.attributes.used(rules);
  const actionNames = [...new Set([...actions.values(), OTHER])];
  const typeNames = [...new Set([...types].map(enc)), OTHER];
  const ruleSet = {
    format: "align-policy/1", name, version: 1,
    schema: { actions: actionNames, resourceTypes: typeNames, attributes: Object.fromEntries(used.map((x) => [x.name, x.core])) },
    rules,
  };
  const map = {
    form: "cedar", schema: schemaText, actions: Object.fromEntries(actions), other: OTHER, resourceTypes: typeNames,
    attributes: used.map(({ name: n, term, kind, exact }) => ({ name: n, kind, term, ...(exact ? { exact } : {}) })),
  };
  const notes = [];
  if (rules.some((x) => x.source.template)) notes.push({ note: "templates are imported as one rule each; the request adapter needs the list of template links", where: file });
  return { ruleSet, map, notes };
}

// A Cedar request, its entities and its template links, as a request of the imported rule set. Throws when Cedar itself
// would not accept the request, or when a number cannot be held exactly.
export function cedarRequest(map, { principal, action, resource, context, entities, links }, cache = {}) {
  cache.schema ??= map.schema === undefined ? null : readSchema(map.schema);
  const { schema } = cache;
  const q = { principal: readUid(principal), action: readUid(action), resource: readUid(resource) };
  const act = uidText(q.action.type, q.action.id);
  const def = schema?.actions.get(act);
  if (schema) {
    if (!def) throw new Error(`the schema has no action ${act}`);
    if (!def.principals.includes(q.principal.type) || !def.resources.includes(q.resource.type)) throw new Error("the schema does not allow this action for this principal and resource");
  }
  q.context = fromJson(context ?? {}, def?.context);
  if (q.context.t !== "Record") throw new Error("the context is not a record");
  if (def) {
    const bad = fields(q.context.m, def.context.attributes);
    if (bad) throw new Error(`the context has ${bad}`);
  }
  if (cache.source !== entities || !cache.entities) {
    cache.source = entities;
    cache.entities = new Entities(entities, schema);
    if (schema)
      for (const [k, e] of cache.entities.byUid) {
        if (schema.actions.has(k)) continue;
        const d = schema.entityTypes.get(e.u.type);
        const bad = d ? fields(e.attrs, d.shape.attributes) ?? [...e.tags.values()].map((v) => (d.tags ? mismatch(v, d.tags) : "tags, which the schema does not have")).find(Boolean) : "a type the schema does not have";
        if (bad) throw new Error(`the entity ${k} has ${bad}`);
      }
  }
  q.entities = cache.entities;
  q.links = (links ?? []).map((l) => ({ id: l.id, template: l.template, args: Object.fromEntries(Object.entries(l.args).map(([k, v]) => [k, readUid(v)])) }));
  const out = { action: Object.hasOwn(map.actions, act) ? map.actions[act] : map.other, resourceType: map.resourceTypes.includes(enc(q.resource.type)) ? enc(q.resource.type) : map.other, principal: {}, resource: {}, context: {} };
  for (const a of map.attributes) {
    const v = present(a, q);
    if (v !== undefined) out[a.name.slice(0, a.name.indexOf("."))][a.name.slice(a.name.indexOf(".") + 1)] = v;
  }
  return out;
}
export { evalTerm };
