// XACML 3.0 policies to a rule set. A XACML expression can be Indeterminate, and combining algorithms treat that with care,
// so each expression is worked out as "is true" and "is false" (neither: Indeterminate), and each policy as six separate
// conditions: Permit, Deny, NotApplicable and the three kinds of Indeterminate. Every XACML Rule becomes one rule whose
// condition says when that rule decides the final answer.
import { MAX } from "../model.mjs";
import { and, Attributes, cmp, cmp2, F, has, holdsAll, Ids, inList, key, member, member2, not, or, overlaps, overlaps2, Refuse, rule, subset2, T, text, within } from "./formula.mjs";
import { halves } from "./cedar-values.mjs";
import { canon, evalTerm, FUNCTIONS, ORDERED, parse, present, rank, readPath, readRequest, shortName, TYPES } from "./xacml-values.mjs";
import { older, upgradePolicy } from "./xacml-older.mjs";
import { check as checkSchema, NS } from "./xacml-schema.mjs";
import { kid, kids, parseXml } from "./xml.mjs";

const FN = /^urn:oasis:names:tc:xacml:(1\.0|2\.0|3\.0):function:([A-Za-z0-9-]+)$/;
const V3 = new Set(["string-equal-ignore-case", "string-starts-with", "string-ends-with", "string-contains", "anyURI-starts-with", "anyURI-ends-with", "anyURI-contains", "any-of", "all-of", "any-of-any", "map"]);
const ORDER = { "less-than": "lt", "less-than-or-equal": "le", "greater-than": "gt", "greater-than-or-equal": "ge" };
const TURN = { lt: "gt", le: "ge", gt: "lt", ge: "le", eq: "eq" };
const UNDO = { lt: "ge", le: "gt", gt: "le", ge: "lt" };
const isConst = (v) => v.value !== undefined;
const isBag = (v) => v.type.endsWith("*");
const inner = (t) => t.replace(/\*$/, "");
const DATES = "dates with different time zones, which engines compare in different ways";
const DIFFERENT = "the kinds of value do not fit the function";

function names(term, kind) {
  const find = (t) => (t.bag ? t.bag : t.args?.map(find).find(Boolean));
  const d = find(term);
  const cat = d ? shortName(d.category) : "";
  const ns = cat === "access-subject" ? "principal" : cat === "resource" ? "resource" : "context";
  const id = d ? (d.steps ? d.steps.map((s) => s.name).filter(Boolean).slice(-2).join("_") : shortName(d.id)) : "value";
  const direct = term.bag || (term.fn?.endsWith("-one-and-only") && term.args[0].bag);
  const extra = direct ? "" : `_${term.fn}`;
  const piece = kind.startsWith("first") || kind.startsWith("last") || kind.startsWith("pieces") ? `_${kind}` : "";
  return { ns, base: `${ns === "context" && !["environment", "action", ""].includes(cat) ? `${cat}_` : ""}${id}${extra}${piece}` };
}
const CORE = { size: "int", text: "string", bool: "bool", set: "set", first: "set", last: "set", pieces: "set", lower: "set" };

class Reader {
  // reading: how to answer where real XACML engines differ (see READINGS). touched: which of those points this policy meets.
  constructor(refs, reading = {}, attributes = new Attributes(names)) {
    this.reading = reading;
    this.touched = new Set();
    this.attributes = attributes;
    this.refs = refs;
    this.leaf = 0;
    this.depth = 0;
    this.times = {};
    this.obligations = [];
    this.advice = 0;
    this.leaves = [];
    this.byId = new Map();
  }
  attr(term, kind, exact) {
    return this.attributes.get(term, kind, { exact, core: CORE[kind.split(" ")[0]] ?? "int" });
  }

  // --- Values ---
  constant(e) {
    const type = TYPES[e.attrs.DataType] ?? this.no(e, `the data type ${e.attrs.DataType} is not supported`);
    if (kids(e).length) this.no(e, "a value with elements inside");
    const value = parse(type, e.text) ?? this.no(e, `"${e.text.trim().slice(0, 40)}" cannot be read exactly as a ${type}`);
    if (Number.isNaN(value)) this.no(e, "the constant NaN, which engines compare in different ways");
    if (value?.bare !== undefined) this.times[value.bare ? "bare" : "zoned"] = true;
    if (type === "date") this.times.offsets = [...new Set([...(this.times.offsets ?? []), value.zone])];
    if (this.times.bare && this.times.zoned) this.no(e, "times with and without a time zone in one policy, which XACML leaves to each engine");
    if (this.times.offsets?.length > 1) this.no(e, DATES);
    return { value, type };
  }
  no(e, reason) {
    throw new Refuse(reason, e.line);
  }
  // A value: {value, type}, {bag, type}, {fn, args, type}, or undefined when it is certain to fail.
  val(e, vars) {
    switch (e.name) {
      case "AttributeValue": return this.constant(e);
      case "AttributeDesignator": {
        const type = TYPES[e.attrs.DataType] ?? this.no(e, `the data type ${e.attrs.DataType} is not supported`);
        const d = { dt: e.attrs.DataType, category: e.attrs.Category, id: e.attrs.AttributeId, must: e.attrs.MustBePresent === "true" || e.attrs.MustBePresent === "1" };
        if (!d.category || !d.id || !["true", "false", "1", "0"].includes(e.attrs.MustBePresent)) this.no(e, "an AttributeDesignator without Category, AttributeId or MustBePresent");
        if (e.attrs.Issuer !== undefined) d.issuer = e.attrs.Issuer;
        return { bag: d, type: `${type}*` };
      }
      case "AttributeSelector": {
        const type = TYPES[e.attrs.DataType] ?? this.no(e, `the data type ${e.attrs.DataType} is not supported`);
        if (e.attrs.ContextSelectorId !== undefined) this.no(e, "an AttributeSelector with a ContextSelectorId");
        if (!e.attrs.Category || !e.attrs.Path) this.no(e, "an AttributeSelector without Category or Path");
        return { bag: { category: e.attrs.Category, steps: readPath(e.attrs.Path, e.scope), must: e.attrs.MustBePresent === "true" }, type: `${type}*` };
      }
      case "VariableReference": return this.variable(e, vars, "val");
      case "Apply": {
        const name = this.fnName(e.attrs.FunctionId, e);
        const f = FUNCTIONS[name];
        if (!f) this.no(e, `the function ${name} is not supported here`);
        const args = kids(e).filter((c) => c.name !== "Description").map((c) => this.val(c, vars));
        const want = f.rest ? args.map((_, i) => (i ? f.rest : f.args[0])) : f.any ? args.map(() => f.args[0]) : f.many && args.length >= f.args.length ? args.map(() => f.args[0]) : f.args;
        if (args.length !== want.length || args.some((a, i) => a && a.type !== want[i])) this.no(e, `${name}: ${DIFFERENT}`);
        if (args.includes(undefined)) return undefined;
        if (args.every(isConst)) {
          const value = f.f(...args.map((a) => a.value));
          return value === undefined ? undefined : { value, type: f.result };
        }
        // A bag of values that are each always there keeps its shape, so that its members can be named in a rule.
        return { fn: name, args, type: f.result };
      }
      default: return this.no(e, `<${e.name}> where a value is expected`);
    }
  }
  fnName(urn, e) {
    const m = FN.exec(urn ?? "");
    if (!m) this.no(e, `the function ${urn} is not part of XACML 3.0`);
    const name = m[2];
    const f = FUNCTIONS[name];
    const v = f ? f.urn : `urn:oasis:names:tc:xacml:${V3.has(name) || /Duration/.test(name) ? "3.0" : name === "time-in-range" ? "2.0" : "1.0"}:function:${name}`;
    // The names that XACML 3.0 keeps for older policies mean the same.
    const older = (/Duration/.test(name) && !name.endsWith("from-string")) || ["any-of", "all-of", "any-of-any"].includes(name);
    if (v !== urn && !(older && m[1] === "1.0")) this.no(e, `the function ${urn} is not part of XACML 3.0`);
    return name;
  }
  variable(e, vars, how) {
    const id = e.attrs.VariableId;
    const v = vars.get(id) ?? this.no(e, `the variable "${id}" is not defined`);
    if (v.open) this.no(e, `the variable "${id}" uses itself`);
    v.open = true;
    const r = this[how](v.e, vars);
    v.open = false;
    return r;
  }
  // Holds when the term gives a value (a bag may be empty).
  ok(v) {
    if (v === undefined) return F;
    if (isConst(v)) return T;
    if (v.bag) return v.bag.must ? has(this.attr(v, "set")) : T;
    return has(this.attr(v, isBag(v) ? "size" : v.type === "boolean" ? "bool" : "text"));
  }

  // --- Conditions ---
  bool(e, vars) {
    if (e.name === "VariableReference") return this.variable(e, vars, "bool");
    if (e.name === "Apply") {
      const name = this.fnName(e.attrs.FunctionId, e);
      const args = kids(e).filter((c) => c.name !== "Description");
      const bools = () => args.map((a) => this.bool(a, vars));
      const canFail = (x) => not(or(x.t, x.f)) !== F && key(x.f) !== key(not(x.t)) && key(x.t) !== key(not(x.f));
      const order = (l) => l.slice(0, -1).some(canFail) && this.touched.add("late");
      if (name === "and" || name === "or") {
        const l = bools();
        order(l);
        const [yes, no] = name === "and" ? ["t", "f"] : ["f", "t"];
        if (this.reading.late) return { [yes]: and(l.map((x) => x[yes])), [no]: or(l.map((x) => x[no])) };
        return l.reduceRight((b, a) => ({ [yes]: and(a[yes], b[yes]), [no]: or(a[no], and(a[yes], b[no])) }), { [yes]: T, [no]: F });
      }
      if (name === "not") {
        if (args.length !== 1) this.no(e, "not takes one argument");
        return (({ t, f }) => ({ t: f, f: t }))(this.bool(args[0], vars));
      }
      if (name === "n-of") {
        const n = args.length ? this.val(args[0], vars) : undefined;
        if (!n || !isConst(n) || n.type !== "integer") this.no(e, "n-of with a number that is not fixed");
        const list = args.slice(1).map((a) => this.bool(a, vars));
        if (n.value < 0n || n.value > BigInt(list.length)) this.no(e, "n-of with a number that its arguments cannot reach");
        order(list);
        // Enough true ones whatever the others give, or too few left to get there.
        if (this.reading.late) {
          const enough = (k, side, i = 0) => (k <= 0 ? T : k > list.length - i ? F : or(and(list[i][side], enough(k - 1, side, i + 1)), enough(k, side, i + 1)));
          return { t: enough(Number(n.value), "t"), f: enough(list.length - Number(n.value) + 1, "f") };
        }
        // Read in order; it stops at the n-th true one or when too few are left, and fails at the first error before that.
        const go = (i, k) => (k === 0 ? { t: T, f: F } : k > list.length - i ? { t: F, f: T } : ((y, x) => ({ t: or(and(list[i].t, y.t), and(list[i].f, x.t)), f: or(and(list[i].t, y.f), and(list[i].f, x.f)) }))(go(i + 1, k - 1), go(i + 1, k)));
        return go(0, Number(n.value));
      }
      if (/^(any|all)-of(-(any|all))?$/.test(name)) {
        if (args[0]?.name !== "Function") this.no(e, `${name} without a function`);
        const f = this.fnName(args[0].attrs.FunctionId, args[0]);
        const rest = args.slice(1).map((a) => this.val(a, vars));
        if (rest.length !== 2) this.no(e, `${name} with ${rest.length} values`);
        return this.higher(name, f, rest, e);
      }
      if (!FUNCTIONS[name]) return this.test(name, args.map((a) => this.val(a, vars)), e);
    }
    const v = this.val(e, vars);
    if (v === undefined) return { t: F, f: F };
    if (v.type !== "boolean") this.no(e, "a condition that is not true or false");
    if (isConst(v)) return v.value ? { t: T, f: F } : { t: F, f: T };
    return { t: cmp("eq", this.attr(v, "bool"), true), f: cmp("eq", this.attr(v, "bool"), false) };
  }
  // A function that gives true or false, on single values and bags.
  test(name, args, e) {
    const type = Object.values(TYPES).filter((t) => name.startsWith(`${t}-`)).sort((a, b) => b.length - a.length)[0];
    const what = type && name.slice(type.length + 1);
    const want = (...types) => {
      if (args.length !== types.length || args.some((a, i) => a && a.type !== types[i])) this.no(e, `${name}: ${DIFFERENT}`);
    };
    const all = () => and(args.map((a) => this.ok(a)));
    // A test has an answer only when every argument has a value: "nothing is outside b" must not hold because b failed.
    const both = (t) => ({ t: and(all(), t), f: and(all(), not(t)) });
    const dead = () => args.includes(undefined);
    if (type && what === "equal") {
      want(type, type);
      return dead() ? { t: F, f: F } : both(this.compare("eq", type, args[0], args[1], e));
    }
    if (type && ORDER[what] && (ORDERED[type] || type === "string")) {
      want(type, type);
      if (type === "string") return dead() ? { t: F, f: F } : both(this.alphabet(ORDER[what], args[0], args[1], e));
      return dead() ? { t: F, f: F } : both(this.compare(ORDER[what], type, args[0], args[1], e));
    }
    if (type && what === "is-in") {
      want(type, `${type}*`);
      return dead() ? { t: F, f: F } : both(this.inBag(type, args[0], args[1]));
    }
    if (type && ["at-least-one-member-of", "subset", "set-equals"].includes(what)) {
      want(`${type}*`, `${type}*`);
      if (dead()) return { t: F, f: F };
      const [a, b] = args;
      return both(what === "at-least-one-member-of" ? this.share(type, a, b) : what === "subset" ? this.inside(type, a, b) : and(this.inside(type, a, b), this.inside(type, b, a)));
    }
    if (name === "string-equal-ignore-case") {
      want("string", "string");
      const low = args.map((a) => a && (isConst(a) ? { value: a.value.toLowerCase(), type: "string" } : { fn: "string-normalize-to-lower-case", args: [a], type: "string" }));
      return dead() ? { t: F, f: F } : both(this.compare("eq", "string", low[0], low[1], e));
    }
    if (name === "time-in-range") {
      want("time", "time", "time");
      if (dead()) return { t: F, f: F };
      const [x, a, b] = args;
      const [after, before, day] = [this.compare("ge", "time", x, a, e), this.compare("le", "time", x, b, e), this.compare("le", "time", a, b, e)];
      return both(or(and(day, after, before), and(not(day), or(after, before))));
    }
    const m = this.one(name, args[0], e);
    if (m) {
      if (args.length !== 2 || (args[1] && args[1].type !== m.type)) this.no(e, `${name}: ${DIFFERENT}`);
      if (dead()) return { t: F, f: F };
      return both(m.on(args[1], false));
    }
    return this.no(e, `the function ${name} is not supported here`);
  }
  // Functions that look at one text with a fixed pattern. on(value, bag) says when it (or some member of the bag) fits.
  one(name, first, e) {
    const m = /^(string|anyURI)-(starts-with|ends-with|contains|regexp-match)$/.exec(name) ?? (["x500Name-match", "rfc822Name-match"].includes(name) ? [0, name.split("-")[0], "match"] : null);
    if (!m) return null;
    if (first && first.type !== (m[2] === "match" && m[1] === "x500Name" ? "x500Name" : "string")) this.no(e, `${name}: ${DIFFERENT}`);
    if (!first || !isConst(first)) this.no(e, `${name} with a pattern that is not fixed`);
    const p = first.value;
    const piece = { start: ["startsWith", "first"], end: ["endsWith", "last"], part: ["contains", "pieces"] };
    const says = (how, s) => (v, bag) => {
      if (isConst(v)) return (bag ? v.value : [v.value]).some((x) => (how === "is" ? x === s : how === "start" ? x.startsWith(s) : how === "end" ? x.endsWith(s) : x.includes(s))) ? T : F;
      if (how === "is") return bag ? member(s, this.attr(v, "set")) : cmp("eq", this.attr(v, "text"), s);
      if (s === "") return bag ? has(this.attr(v, "set")) : has(this.attr(v, "text"));
      return bag ? member(s, this.attr(v, `${piece[how][1]} ${s.length}`)) : text(piece[how][0], this.attr(v, "text"), s);
    };
    const any = (list) => (v, bag) => or(list.map((f) => f(v, bag)));
    if (m[2] !== "match" && m[2] !== "regexp-match") return { type: m[1], on: says({ "starts-with": "start", "ends-with": "end", contains: "part" }[m[2]], p) };
    if (m[2] === "regexp-match") return { type: m[1], on: any(this.regexp(p, e).map(({ how, words, from }) => {
      if (words.length === 1) return says(how, words[0]);
      const last = says(how === "is" || how === "end" ? "end" : "part", words.at(-1));
      return (v, bag) => {
        if (m[1] !== "string") this.no(e, `the pattern "${p}" on a URI`);
        let rest = v;
        for (const [i, w] of words.slice(0, -1).entries()) {
          const fn = `${bag ? "texts" : "text"} ${i === 0 && from ? "past" : "after"}`;
          if (isConst(rest)) {
            const value = FUNCTIONS[fn].f(rest.value, w);
            if (value === undefined) return F;
            rest = { value, type: rest.type };
          } else rest = { fn, args: [rest, { value: w, type: "string" }], type: rest.type };
        }
        return last(rest, bag);
      };
    })) };
    if (m[1] === "x500Name") return { type: "x500Name", on: any([says("is", p), says("end", `,${p}`)]) };
    if (p.includes("@")) return { type: "rfc822Name", on: says("is", parse("rfc822Name", p) ?? this.no(e, `the mail pattern "${p}"`)) };
    return { type: "rfc822Name", on: says("end", p.startsWith(".") ? p.toLowerCase() : `@${p.toLowerCase()}`) };
  }
  // The order of two texts, one of them fixed: the first place where they differ decides, and a text comes before a longer
  // one that starts with it.
  alphabet(op, a, b, e) {
    if (isConst(a) && !isConst(b)) return this.alphabet(TURN[op], b, a, e);
    if (!isConst(b)) this.no(e, "an order between two texts that are not fixed");
    const s = b.value;
    if (/[\uD800-\uFFFF]/.test(s) || s.length > 60) this.no(e, "the order of a long text or one with rare letters");
    const same = isConst(a) ? (a.value === s ? T : F) : cmp("eq", this.attr(a, "text"), s);
    let less;
    if (isConst(a)) less = /[\uD800-\uFFFF]/.test(a.value) ? this.no(e, "the order of a text with rare letters") : a.value < s ? T : F;
    else less = or([...s].map((c, i) => and(text("startsWith", this.attr(a, "text"), s.slice(0, i)), or(cmp("eq", this.attr(a, "text"), s.slice(0, i)), cmp("lt", this.attr(a, `letter ${i}`), c.charCodeAt(0))))));
    return { lt: less, le: or(less, same), gt: and(not(less), not(same)), ge: not(less) }[op];
  }
  // The patterns that say the same as plain text tests: words joined by |, with .* or ^ and $ at their ends.
  regexp(p, e) {
    const parts = [];
    let depth = 0;
    let now = "";
    for (let i = 0; i < p.length; i++) {
      if (p[i] === "\\") now += p[i] + (p[++i] ?? "");
      else if (p[i] === "|" && !depth) {
        parts.push(now);
        now = "";
      } else {
        if (p[i] === "(") depth++;
        if (p[i] === ")") depth--;
        now += p[i];
      }
    }
    parts.push(now);
    return parts.flatMap((part) => {
      let s = part;
      const from = s.startsWith("^");
      if (from) s = s.slice(1);
      const to = /(^|[^\\])(\\\\)*\$$/.test(s);
      if (to) s = s.slice(0, -1);
      // ".*" at an end that is open anyway adds nothing; at a closed end it opens it, but "." does not match a line end.
      const words = [""];
      for (let i = 0; i < s.length; i++) {
        const next = s[i + 1] ?? "";
        if (s[i] === "\\") {
          if (!/[\\|.?*+(){}[\]^$-]/.test(next)) this.no(e, `the pattern "${p}"`);
          if (/[?*+{]/.test(s[i + 2] ?? "")) this.no(e, `the pattern "${p}"`);
          words[words.length - 1] += next;
          i++;
        } else if (/[?*+{]/.test(next)) {
          // A letter that may be there any number of times, or once more, at an open end: only the fixed part matters.
          const first = i === 0 && !from;
          const open = i + 2 === s.length && !to;
          if (s[i] === "." && next === "*" && !first && !open) {
            words.push("");
            i++;
            continue;
          }
          if (/[()[\]{}^$]/.test(s[i])) this.no(e, `the pattern "${p}"`);
          if (next === "*" || next === "?") {
            if (!first && !open) return this.no(e, `the pattern "${p}"`);
          } else return this.no(e, `the pattern "${p}"`);
          i++;
        } else if (/[.?*+(){}[\]^$]/.test(s[i])) this.no(e, `the pattern "${p}"`);
        else words[words.length - 1] += s[i];
      }
      // An empty part says nothing, except that a closed end is open there after all.
      const starts = from && (words[0] !== "" || words.length === 1);
      const ends = to && (words.at(-1) !== "" || words.length === 1);
      const some = words.length === 1 ? words : words.filter((w) => w !== "");
      // Then a line end inside the text would matter, and it could not be seen any more.
      if (words.length > 1 && (starts !== from || ends !== to || !some.length)) this.no(e, `the pattern "${p}"`);
      return [{ how: starts && ends ? "is" : starts ? "start" : ends ? "end" : "part", words: some, from: starts }];
    });
  }
  compare(op, type, a, b, e) {
    if (isConst(a) && isConst(b)) {
      if (op === "eq") return canon(type, a.value) === canon(type, b.value) ? T : F;
      const [x, y] = [rank(type, a.value), rank(type, b.value)];
      return { lt: x < y, le: x <= y, gt: x > y, ge: x >= y }[op] ? T : F;
    }
    if (isConst(a)) return this.compare(TURN[op], type, b, a, e);
    if (op === "eq") {
      if (type === "boolean") return isConst(b) ? cmp("eq", this.attr(a, "bool"), b.value) : cmp2("eq", this.attr(a, "bool"), this.attr(b, "bool"));
      if (type === "integer" && isConst(b) && small(b.value)) return cmp("eq", this.attr(a, "rank"), b.value);
      const x = this.attr(a, "text");
      return isConst(b) ? cmp("eq", x, canon(type, b.value)) : cmp2("eq", x, this.attr(b, "text"));
    }
    return this.against(op, type, (half, exact) => this.attr(a, `rank${half}`, exact), isConst(b) ? rank(type, b.value) : (half, exact) => this.attr(b, `rank${half}`, exact));
  }
  // left op right on ranks. A double, or a number past the range of the core language, goes in two halves.
  against(op, type, left, right) {
    const fixed = typeof right === "bigint";
    if (type !== "double" && (!fixed || small(right))) return fixed ? cmp(op, left(""), right) : cmp2(op, left("", true), right("", true));
    const [h, l] = [left(" high"), left(" low")];
    const [rh, rl] = fixed ? halves(right) : [right(" high"), right(" low")];
    const c = fixed ? cmp : cmp2;
    return or(c(`${op[0]}t`, h, rh), and(c("eq", h, rh), c(op, l, rl)));
  }
  words(type, v) {
    return v.value.map((x) => canon(type, x));
  }
  // Members of a bag that is written out, or null.
  parts(v) {
    return v.fn?.endsWith("-bag") && !v.fn.startsWith("bag") ? v.args : isConst(v) ? v.value.map((value) => ({ value, type: inner(v.type) })) : null;
  }
  inBag(type, x, bag) {
    const list = this.parts(bag);
    if (list) {
      const good = and(this.ok(x), list.map((y) => this.ok(y)));
      const fixed = list.filter(isConst);
      if (!isConst(x) && fixed.length > 1 && type !== "double" && type !== "boolean") return and(good, or(inList(this.attr(x, "text"), fixed.map((y) => canon(type, y.value))), list.filter((y) => !isConst(y)).map((y) => this.compare("eq", type, x, y))));
      return and(good, or(list.map((y) => this.compare("eq", type, x, y))));
    }
    const s = this.attr(bag, "set");
    if (isConst(x)) return member(canon(type, x.value), s);
    if (type === "boolean") return or(and(this.compare("eq", type, x, { value: true, type }), member("true", s)), and(this.compare("eq", type, x, { value: false, type }), member("false", s)));
    return member2(this.attr(x, "text"), s);
  }
  share(type, a, b) {
    for (const [x, y] of [[a, b], [b, a]]) {
      const list = this.parts(x);
      if (list && !isConst(x)) return and(this.ok(x), this.ok(y), or(list.map((v) => this.inBag(type, v, y))));
    }
    if (isConst(a) && isConst(b)) return this.words(type, a).some((x) => this.words(type, b).includes(x)) ? T : F;
    if (isConst(a)) return this.share(type, b, a);
    if (isConst(b)) return overlaps(this.attr(a, "set"), this.words(type, b));
    return overlaps2(this.attr(a, "set"), this.attr(b, "set"));
  }
  inside(type, a, b) {
    const good = and(this.ok(a), this.ok(b));
    const none = (v) => and(this.ok(v), not(has(this.attr(v, "set"))));
    const list = this.parts(a);
    if (list) return and(good, list.map((x) => (isConst(b) && isConst(x) ? (this.words(type, b).includes(canon(type, x.value)) ? T : F) : this.inBag(type, x, b))));
    const other = this.parts(b);
    if (other && !isConst(b)) {
      // Every member of a is one of these values: not expressible member by member, so read b as one bag.
      return or(none(a), and(good, subset2(this.attr(a, "set"), this.attr(b, "set"))));
    }
    if (isConst(b)) return and(good, or(none(a), b.value.length ? within(this.attr(a, "set"), this.words(type, b)) : F));
    return and(good, or(none(a), subset2(this.attr(a, "set"), this.attr(b, "set"))));
  }
  // Says when some member of a bag makes f(x, member) true.
  some(name, x, bag, e) {
    const type = Object.values(TYPES).filter((t) => name.startsWith(`${t}-`)).sort((a, b) => b.length - a.length)[0];
    const what = type && name.slice(type.length + 1);
    const fit = (a, b) => (a && a.type !== a0(a) ? this.no(e, `${name}: ${DIFFERENT}`) : a && b && (a.type !== type || b.type !== `${type}*`) && this.no(e, `${name}: ${DIFFERENT}`));
    const a0 = (a) => a.type;
    if (type && what === "equal") {
      fit(x, bag);
      return this.inBag(type, x, bag);
    }
    if (type && ORDER[what] && ORDERED[type]) {
      fit(x, bag);
      const op = TURN[ORDER[what]];
      const list = this.parts(bag);
      if (list) return or(list.map((y) => this.compare(op, type, y, x, e)));
      const end = op === "lt" || op === "le" ? "least" : "most";
      return this.against(op, type, (half, exact) => this.attr(bag, `${end}${half}`, exact), isConst(x) ? rank(type, x.value) : (half, exact) => this.attr(x, `rank${half}`, exact));
    }
    if (name === "string-equal-ignore-case") {
      if ((x && x.type !== "string") || bag.type !== "string*") this.no(e, `${name}: ${DIFFERENT}`);
      const list = this.parts(bag);
      if (list) return or(list.map((y) => this.test(name, [x, y], e).t));
      const lower = this.attr(bag, "lower");
      return isConst(x) ? member(x.value.toLowerCase(), lower) : member2(this.attr({ fn: "string-normalize-to-lower-case", args: [x], type: "string" }, "text"), lower);
    }
    const m = this.one(name, x, e);
    if (!m) this.no(e, `the function ${name} is not supported here`);
    if (bag.type !== `${m.type}*`) this.no(e, `${name}: ${DIFFERENT}`);
    const list = isConst(bag) ? null : this.parts(bag);
    return list ? or(list.map((y) => m.on(y, false))) : m.on(bag, true);
  }
  higher(name, f, [a, b], e) {
    if (!a || !b) return { t: F, f: F };
    const good = and(this.ok(a), this.ok(b));
    const none = (v) => (this.parts(v) ? (this.parts(v).length ? F : T) : not(has(this.attr(v, "set"))));
    // Two bags of which one is empty: the text of XACML makes "all" true then, and some engines say false.
    const gap = name === "any-of-all" ? none(b) : name === "all-of-any" ? none(a) : name === "all-of-all" ? or(none(a), none(b)) : F;
    // One engine also fails "any-of-any" when only the second bag is empty.
    const lost = name === "any-of-any" ? and(not(none(a)), none(b)) : F;
    if (gap !== F || lost !== F) this.touched.add("empty");
    const done = (whole) => {
      const t = this.reading.empty ? and(whole, not(gap)) : whole;
      return { t: and(good, t), f: and(good, not(t), this.reading.empty ? not(lost) : T) };
    };
    if (name === "any-of") {
      if (isBag(a) || !isBag(b)) this.no(e, "any-of needs one value and then one bag");
      return done(this.some(f, a, b, e));
    }
    const type = Object.values(TYPES).filter((t) => f.startsWith(`${t}-`)).sort((x, y) => y.length - x.length)[0];
    const what = type && f.slice(type.length + 1);
    const op = what === "equal" ? "eq" : ORDERED[type] ? ORDER[what] : undefined;
    if (!op) {
      // Other functions: go through the members that are written out, one by one.
      const [xs, ys] = [name === "all-of" ? [a] : this.parts(a), this.parts(b)];
      const every = name.endsWith("all") || name === "all-of";
      if (!xs || (every && !ys) || !(this.one(f, xs[0] ?? { value: "", type: "string" }, e) || f === "string-equal-ignore-case")) this.no(e, `${name} with the function ${f}`);
      if (isBag(a) !== (name !== "all-of") || !isBag(b)) this.no(e, `${name}: ${DIFFERENT}`);
      const row = (x) => (every ? and(ys.map((y) => this.test(f, [x, y], e).t)) : this.some(f, x, b, e));
      // "any-of-all" is: for every member of the second bag there is one in the first.
      if (name === "any-of-all") return done(and(ys.map((y) => or(xs.map((x) => this.test(f, [x, y], e).t)))));
      return done(name === "all-of" ? row(a) : (name.startsWith("any") ? or : and)(xs.map(row)));
    }
    const wantA = name === "all-of" ? type : `${type}*`;
    if (a.type !== wantA || b.type !== `${type}*`) this.no(e, `${name}: ${DIFFERENT}`);
    const edge = (v, end) => (isConst(v) ? v.value.map((x) => rank(type, x)).reduce((x, y) => (end === "least" === y < x ? y : x)) : (half, exact) => this.attr(v, `${end}${half}`, exact));
    const ends = (o, x, xe, y, ye) => {
      // Nothing to compare: the callers say what an empty bag means.
      if ([x, y].some((v) => isConst(v) && !v.value.length)) return F;
      const [l, r] = [edge(x, xe), edge(y, ye)];
      if (typeof l === "bigint" && typeof r === "bigint") return { lt: l < r, le: l <= r, gt: l > r, ge: l >= r }[o] ? T : F;
      return typeof l === "bigint" ? this.against(TURN[o], type, r, l) : this.against(o, type, l, r);
    };
    const less = op === "lt" || op === "le";
    if (name === "all-of") {
      // Every member of b fits: there is none that does not.
      if (op === "eq") {
        if (!isConst(a)) return done(or(none(b), subset2(this.attr(b, "set"), this.attr({ fn: `${type}-bag`, args: [a], type: `${type}*` }, "set"))));
        return done(or(none(b), isConst(b) ? (this.words(type, b).every((x) => x === canon(type, a.value)) ? T : F) : within(this.attr(b, "set"), [canon(type, a.value)])));
      }
      const w = Object.keys(ORDER).find((k) => ORDER[k] === UNDO[op]);
      return done(not(this.some(`${type}-${w}`, a, b, e)));
    }
    if (name === "any-of-any") {
      if (op === "eq") return done(this.share(type, a, b));
      return done(and(not(none(a)), not(none(b)), less ? ends(op, a, "least", b, "most") : ends(op, a, "most", b, "least")));
    }
    if (name === "all-of-any") {
      if (op === "eq") return done(this.inside(type, a, b));
      return done(or(none(a), and(not(none(b)), less ? ends(op, a, "most", b, "most") : ends(op, a, "least", b, "least"))));
    }
    if (op === "eq") {
      // Every member of b equals one value: b holds a single value, however often.
      const single = (x, y) => {
        const v = { fn: `${type}-union`, args: [x, y], type: `${type}*` };
        return isConst(x) && isConst(y) ? (new Set([...this.words(type, x), ...this.words(type, y)]).size === 1 ? T : F) : cmp("eq", this.attr(v, "size"), 1);
      };
      return done(name === "any-of-all" ? or(none(b), this.inside(type, b, a)) : or(none(a), none(b), single(a, b)));
    }
    if (name === "any-of-all") return done(or(none(b), and(not(none(a)), less ? ends(op, a, "least", b, "least") : ends(op, a, "most", b, "most"))));
    return done(or(none(a), none(b), less ? ends(op, a, "most", b, "least") : ends(op, a, "least", b, "most")));
  }

  // --- Targets ---
  target(e, vars) {
    if (!e) return { t: T, f: F };
    const unsure = (x) => not(or(x.t, x.f)) !== F;
    const every = (list) => {
      if (e.old && list.slice(0, -1).some(unsure)) this.touched.add("order");
      const before = (i) => (e.old && this.reading.order ? list.slice(0, i).map((x) => x.t) : []);
      return { t: and(list.map((x) => x.t)), f: or(list.map((x, i) => and(x.f, before(i)))) };
    };
    const only = (p, name) => {
      for (const c of kids(p)) if (c.name !== name) this.no(c, `<${c.name}> inside <${p.name}>`);
      return kids(p);
    };
    return every(only(e, "AnyOf").map((any) => {
      const all = only(any, "AllOf").map((x) => every(only(x, "Match").map((m) => this.match(m, vars))));
      if (!all.length) this.no(any, "an empty AnyOf");
      return { t: or(all.map((x) => x.t)), f: and(all.map((x) => x.f)) };
    }));
  }
  match(e) {
    const f = this.fnName(e.attrs.MatchId, e);
    const [v, d] = kids(e);
    if (kids(e).length !== 2 || v.name !== "AttributeValue" || !["AttributeDesignator", "AttributeSelector"].includes(d.name)) this.no(e, "a Match needs a value and then an attribute");
    const bag = this.val(d, new Map());
    const t = this.some(f, this.constant(v), bag, e);
    return { t, f: and(this.ok(bag), not(t)) };
  }

  // --- Rules and policies: each gives {P, D, NA, IP, ID, IX, leaves}. ---
  // Says when every duty's values can be worked out, for a Permit and for a Deny: a failure makes the answer Indeterminate.
  duties(e, vars) {
    const good = { Permit: [], Deny: [] };
    for (const [box, item, on] of [["ObligationExpressions", "ObligationExpression", "FulfillOn"], ["AdviceExpressions", "AdviceExpression", "AppliesTo"]])
      for (const b of kids(e, box))
        for (const o of kids(b, item)) {
          const list = good[o.attrs[on]] ?? this.no(o, `an ${item} without ${on}`);
          if (item === "AdviceExpression") this.advice++;
          else this.obligations.push({ id: o.attrs.ObligationId, on: o.attrs[on], line: o.line });
          for (const a of kids(o, "AttributeAssignmentExpression")) {
            const x = kids(a)[0] ?? this.no(a, "an empty attribute assignment");
            const name = x.name === "Apply" ? this.fnName(x.attrs.FunctionId, x) : "";
            if (name && !FUNCTIONS[name]) list.push((({ t, f }) => or(t, f))(this.bool(x, vars)));
            else list.push(this.ok(this.val(x, vars)));
          }
        }
    return { P: and(good.Permit), D: and(good.Deny) };
  }
  rule(e, vars, path) {
    const effect = e.attrs.Effect;
    if ((effect !== "Permit" && effect !== "Deny") || !e.attrs.RuleId) this.no(e, "a Rule without RuleId or Effect");
    const duty = this.duties(e, vars);
    const target = this.target(kid(e, "Target"));
    const c = kid(e, "Condition");
    if (c && kids(c).length !== 1) this.no(c, "a Condition needs one expression");
    const cond = c ? this.bool(kids(c)[0], vars) : { t: T, f: F };
    const yes = and(target.t, cond.t, effect === "Permit" ? duty.P : duty.D);
    const NA = or(target.f, and(target.t, cond.f));
    const bad = not(or(yes, NA));
    const permit = effect === "Permit";
    const leaf = { n: this.leaf++, id: e.attrs.RuleId, effect, g: yes, line: e.line, policy: path };
    return { P: permit ? yes : F, D: permit ? F : yes, NA, IP: permit ? bad : F, ID: permit ? F : bad, IX: F, leaves: [leaf], effect };
  }
  policy(e, path = []) {
    if (++this.depth > 30) this.no(e, "policies nested too deeply");
    if (e.ns !== NS) this.no(e, `the namespace ${e.ns || "(none)"} is not XACML 3.0`);
    const isSet = e.name === "PolicySet";
    const id = e.attrs[isSet ? "PolicySetId" : "PolicyId"];
    const alg = e.attrs[isSet ? "PolicyCombiningAlgId" : "RuleCombiningAlgId"];
    if (!id || !alg) this.no(e, `a ${e.name} without its id or combining algorithm`);
    // Two policies with one id: a reference to it, or a report of it, would mean either. A policy that is used twice is one policy.
    const before = this.byId.get(`${e.name} ${id}`);
    if (before && before !== e) this.no(e, `two policies with the id "${id}"`);
    this.byId.set(`${e.name} ${id}`, e);
    const where = [...path, id];
    const known = ["Description", "PolicyIssuer", "PolicyDefaults", "PolicySetDefaults", "Target", "CombinerParameters", "RuleCombinerParameters", "PolicyCombinerParameters", "PolicySetCombinerParameters", "VariableDefinition", "Rule", "Policy", "PolicySet", "PolicyIdReference", "PolicySetIdReference", "ObligationExpressions", "AdviceExpressions"];
    for (const c of kids(e)) if (!known.includes(c.name)) this.no(c, `<${c.name}> inside <${e.name}>`);
    if (kids(e, "PolicyIssuer").length) this.no(e, "a policy with an issuer (delegation)");
    if (!kid(e, "Target")) this.no(e, `a ${e.name} without a Target`);
    const vars = new Map();
    for (const v of kids(e, "VariableDefinition")) {
      if (vars.has(v.attrs.VariableId)) this.no(v, `the variable "${v.attrs.VariableId}" is defined twice`);
      vars.set(v.attrs.VariableId, { e: kids(v)[0] ?? this.no(v, "an empty variable") });
    }
    // A definition nobody uses must still be sound, or a real engine would not load the policy.
    // One that reads a later one is not loaded by every engine.
    const ready = new Map();
    for (const [id, v] of vars) {
      this.earlier(v.e, ready, vars);
      this.check(v, vars);
      ready.set(id, v);
    }
    const target = this.target(kid(e, "Target"));
    let children;
    if (isSet) {
      children = kids(e).filter((c) => /^Policy(Set)?(IdReference)?$/.test(c.name)).map((c) => () => {
        if (!c.name.endsWith("IdReference")) return this.policy(c, where);
        const hit = this.refs.filter((r) => r.name === c.name.slice(0, -11) && r.attrs[c.name.replace("Reference", "")] === c.text.trim());
        if (hit.length !== 1 || Object.keys(c.attrs).length) this.no(c, hit.length ? `the reference ${c.text.trim()} does not name one policy` : `the policy ${c.text.trim()} is not among the files given with this one`);
        if (where.includes(c.text.trim())) this.no(c, "a policy that refers to itself");
        return this.policy(hit[0], where);
      });
    } else {
      const rules = kids(e, "Rule");
      const ids = new Set(rules.map((r) => r.attrs.RuleId));
      if (ids.size !== rules.length) this.no(e, "two rules with one RuleId");
      children = rules.map((r) => () => this.rule(r, vars, where));
    }
    const m = /^urn:oasis:names:tc:xacml:(1\.0|1\.1|3\.0):(rule|policy)-combining-algorithm:([a-z-]+)$/.exec(alg);
    if (!m || (m[2] === "policy") !== isSet) this.no(e, `the combining algorithm ${alg}`);
    const name = m[3].replace(/^ordered-/, "");
    const old = m[1] !== "3.0";
    let list = children.map((f) => f());
    if (isSet && name === "deny-overrides" && !old && list.some((c) => c.IP !== F || c.ID !== F)) {
      this.touched.add("flat");
      if (this.reading.flat) list = list.map((c) => this.untracked(c));
    }
    let r;
    if (name === "first-applicable" && m[1] === "1.0") r = this.untracked(this.first(list));
    else if (name === "only-one-applicable" && isSet && m[1] === "1.0") r = this.untracked(this.onlyOne(list));
    else if (name === "deny-overrides" || name === "permit-overrides") {
      if (m[1] === (m[3].startsWith("ordered-") ? "1.0" : "1.1")) this.no(e, `the combining algorithm ${alg}`);
      r = old ? this.oldOverrides(list, name === "deny-overrides", isSet) : this.overrides(list, name === "deny-overrides");
    } else if ((name === "deny-unless-permit" || name === "permit-unless-deny") && !old && m[3] === name) r = this.unless(list, name === "deny-unless-permit", id, where, e.line);
    else this.no(e, `the combining algorithm ${alg}`);
    this.depth--;
    // The policy's own target. When it is Indeterminate, so is any decision under it.
    const u = not(or(target.t, target.f));
    const duty = this.duties(e, vars);
    // A duty that fails turns this policy's Permit or Deny into the Indeterminate of the same kind.
    r = { ...r, P: and(r.P, duty.P), D: and(r.D, duty.D), IP: or(r.IP, and(r.P, not(duty.P))), ID: or(r.ID, and(r.D, not(duty.D))), leaves: r.leaves.map((l) => ({ ...l, g: and(l.g, l.effect === "Permit" ? duty.P : duty.D) })) };
    // Before 3.0 an error in the target left no decision at all, whatever the policy holds.
    if (e.old) return { target, ...Object.fromEntries(["P", "D", "IP", "ID"].map((k) => [k, and(target.t, r[k])])), NA: or(target.f, and(target.t, r.NA)), IX: or(u, and(target.t, r.IX)), leaves: r.leaves.map((l) => ({ ...l, g: and(target.t, l.g) })) };
    return {
      target, P: and(target.t, r.P), D: and(target.t, r.D), NA: or(target.f, and(r.NA, not(target.f))),
      IP: or(and(target.t, r.IP), and(u, or(r.P, r.IP))), ID: or(and(target.t, r.ID), and(u, or(r.D, r.ID))), IX: or(and(target.t, r.IX), and(u, r.IX)),
      leaves: r.leaves.map((l) => ({ ...l, g: and(target.t, l.g) })),
    };
  }
  earlier(e, seen, vars) {
    const id = e.attrs.VariableId;
    if (e.name === "VariableReference" && vars.has(id) && !seen.has(id)) this.no(e, `the variable "${id}" is read before it is defined`);
    for (const c of kids(e)) this.earlier(c, seen, vars);
  }
  check(v, vars) {
    v.open = true;
    const e = v.e;
    const name = e.name === "Apply" ? FN.exec(e.attrs.FunctionId ?? "")?.[2] : "";
    if (name && !FUNCTIONS[name]) this.bool(e, vars);
    else if (e.name === "VariableReference") this.variable(e, vars, "bool");
    else this.val(e, vars);
    v.open = false;
  }
  // The leaves that decide: those of the winning effect, and only while the whole gives that effect.
  keep(list, P, D) {
    return list.flatMap((c) => c.leaves.map((l) => ({ ...l, g: and(l.g, l.effect === "Permit" ? P : D) })));
  }
  rest(P, D, NA, IP, ID, list, leaves) {
    return { P, D, NA, IP, ID, IX: not(or(P, D, NA, IP, ID)), leaves: leaves ?? this.keep(list, P, D) };
  }
  overrides(list, deny) {
    const [w, l] = deny ? ["D", "P"] : ["P", "D"];
    const some = (k) => or(list.map((c) => c[k]));
    const win = some(w);
    const x = or(some("IX"), and(some(`I${w}`), or(some(`I${l}`), some(l))));
    const iw = and(some(`I${w}`), not(or(win, x)));
    const lose = and(some(l), not(or(win, x, iw)));
    const il = and(some(`I${l}`), not(or(win, x, iw, lose)));
    const NA = and(list.map((c) => c.NA));
    const r = { [w]: win, [l]: lose, [`I${w}`]: iw, [`I${l}`]: il };
    return { P: r.P, D: r.D, NA, IP: r.IP, ID: r.ID, IX: and(x, not(win)), leaves: this.keep(list, r.P, r.D) };
  }
  // The deprecated 1.0 and 1.1 algorithms, which know only one kind of Indeterminate.
  oldOverrides(list, deny, isSet) {
    const [w, l] = deny ? ["D", "P"] : ["P", "D"];
    const some = (k) => or(list.map((c) => c[k]));
    const bad = (c) => or(c.IP, c.ID, c.IX);
    const all = or(list.map(bad));
    const NA = and(list.map((c) => c.NA));
    let win = some(w);
    let lose;
    if (!isSet) lose = and(some(l), not(win), not(some(`I${w}`)));
    else if (deny) {
      // 1.0 policy deny-overrides: an error in any policy is a Deny.
      win = or(win, all);
      lose = and(some(l), not(win));
    } else lose = and(some(l), not(win));
    const [P, D] = deny ? [lose, win] : [win, lose];
    const leaves = this.keep(list, P, D);
    if (isSet && deny && all !== F) leaves.push({ n: this.leaf++, id: "error-in-policy", effect: "Deny", g: and(all, not(some(w))), policy: [] });
    return this.rest(P, D, NA, F, F, list, leaves);
  }
  unless(list, deny, id, path, line) {
    const [w, l] = deny ? ["P", "D"] : ["D", "P"];
    const win = or(list.map((c) => c[w]));
    const lose = not(win);
    const [P, D] = deny ? [win, lose] : [lose, win];
    const leaves = this.keep(list, P, D);
    const effect = deny ? "Deny" : "Permit";
    leaves.push({ n: this.leaf++, id: "otherwise", effect, g: and(lose, not(or(list.map((c) => c[l])))), policy: path, line });
    return { P, D, NA: F, IP: F, ID: F, IX: F, leaves };
  }
  // first-applicable and only-one-applicable do not track the kinds of Indeterminate, so XACML (appendix C.1) has an outer
  // policy read theirs as Indeterminate{DP}, the kind that also holds back a permit under deny-overrides.
  untracked(r) {
    return { ...r, IP: F, ID: F, IX: or(r.IP, r.ID, r.IX) };
  }
  first(list) {
    let open = T;
    const out = { P: [], D: [], IP: [], ID: [], IX: [] };
    const leaves = [];
    for (const c of list) {
      for (const k of Object.keys(out)) out[k].push(and(open, c[k]));
      leaves.push(...c.leaves.map((l) => ({ ...l, g: and(open, l.g) })));
      open = and(open, c.NA);
    }
    return { ...Object.fromEntries(Object.entries(out).map(([k, v]) => [k, or(v)])), NA: open, leaves };
  }
  onlyOne(list) {
    const pick = list.map((c, i) => and(c.target.t, list.filter((_, j) => j !== i).map((x) => x.target.f)));
    const of = (k) => or(list.map((c, i) => and(pick[i], c[k])));
    const NA = or(and(list.map((c) => c.target.f)), of("NA"));
    return this.rest(of("P"), of("D"), NA, of("IP"), of("ID"), list, list.flatMap((c, i) => c.leaves.map((l) => ({ ...l, g: and(pick[i], l.g) }))));
  }
}
const small = (n) => n < BigInt(MAX) && n > -BigInt(MAX);
const ANY = "(any)";

// XACML 3.0 leaves these points open enough that engines in use differ. late: "or", "and" and "n-of" still answer when an
// earlier part fails and a later one settles it. empty: a test of every member of two bags is false when a bag is empty.
// flat: an error in one policy of a set holds back the permit of another under deny-overrides, whatever kind of error it is.
// order: in the older versions an error in one part of a target counts even when a later part does not match.
const READINGS = Array.from({ length: 15 }, (_, n) => n + 1).map((n) => Object.fromEntries(["late", "empty", "flat", "order"].filter((_, i) => n & (1 << i)).map((k) => [k, true])));

// source: one XACML document. refs: texts of the policies it refers to. Gives {ruleSet, map, notes} or throws Refuse.
export function importXacml(source, { file = "policy.xml", name = "xacml", refs = [], obligations = "refuse" } = {}) {
  let r;
  let top;
  const at = (e) => (e.where === undefined ? file : `${file}:${e.where}`);
  try {
    const read = (t) => {
      const e = parseXml(t);
      return older(e) ? upgradePolicy(e) : e;
    };
    const root = read(source);
    if (root.name !== "Policy" && root.name !== "PolicySet") throw new Refuse("this is not a XACML Policy or PolicySet", root.line);
    if (root.ns !== NS) throw new Refuse(`the namespace ${root.ns || "(none)"} is not XACML 3.0`, root.line);
    checkSchema(root);
    // A policy inside this document is not one that a reference can name: engines look only among policies of their own.
    const known = refs.map(read);
    known.forEach((e) => checkSchema(e));
    r = new Reader(known);
    top = r.policy(root);
    // Where engines differ, a permit has to hold in every reading this policy can meet.
    const others = READINGS.filter((x) => Object.keys(x).every((k) => r.touched.has(k))).map((x) => new Reader(known, x, r.attributes).policy(root).P);
    const all = and(others.filter((P) => key(P) !== key(top.P)));
    if (all !== T) {
      top.leaves = [...top.leaves.map((l) => (l.effect === "Permit" ? { ...l, g: and(l.g, all) } : l)), { n: r.leaf++, id: "engines-differ", effect: "Deny", g: and(top.P, not(all)), policy: [] }];
      r.differ = true;
    }
    const must = r.obligations.filter((o) => o.on === "Permit");
    if (must.length && obligations === "refuse") throw new Refuse("an obligation on Permit: this language cannot carry a duty, and a permit without it would allow more than the policy does", must[0].line);
  } catch (e) {
    if (!(e instanceof Refuse)) throw e;
    e.where = at(e);
    throw Object.assign(e, { all: [{ refused: e.reason, where: e.where }] });
  }
  const ids = new Ids();
  const rules = [];
  for (const l of top.leaves) {
    const tail = l.id.split(":").slice(-2).join(":");
    const id = ids.take([l.id, tail].find((x) => /^[A-Za-z][A-Za-z0-9_.:-]{0,50}$/.test(x)), `rule-${l.n + 1}`);
    rules.push(rule(id, l.effect === "Permit" ? "permit" : "forbid", "*", "*", l.g, { form: "xacml", ref: l.line === undefined ? file : `${file}:${l.line}`, rule: l.id, policy: l.policy }));
  }
  const used = r.attributes.used(rules);
  const ruleSet = {
    format: "align-policy/1", name, version: 1,
    schema: { actions: [ANY], resourceTypes: [ANY], attributes: Object.fromEntries(used.map((x) => [x.name, x.core])) },
    rules,
  };
  const map = { form: "xacml", any: ANY, times: r.times, attributes: used.map(({ name: n, term, kind, exact }) => ({ name: n, kind, term, ...(exact ? { exact } : {}) })) };
  const notes = [{ note: "XACML answers NotApplicable and Indeterminate become deny with no reasons", where: file }];
  if (r.differ) notes.push({ note: "XACML engines differ on parts of this policy (errors inside and/or/n-of, tests of empty bags, or an error in one policy beside the permit of another); it permits only where all readings permit, and the rule engines-differ marks the rest", where: file });
  if (r.advice) notes.push({ note: `${r.advice} advice expressions are not carried over; XACML lets an enforcement point ignore them`, where: file });
  for (const o of r.obligations) notes.push({ note: `the obligation ${o.id} on ${o.on} is not carried over: the enforcement point must carry it out`, where: `${file}:${o.line}` });
  return { ruleSet, map, notes, touched: [...r.touched] };
}

export function xacmlRequest(map, text, { now = Date.now() } = {}) {
  const q = { categories: readRequest(text), now, offsets: new Set(map.times.offsets) };
  const out = { action: map.any, resourceType: map.any, principal: {}, resource: {}, context: {} };
  for (const a of map.attributes) {
    const v = present(a, q);
    if (v !== undefined) out[a.name.slice(0, a.name.indexOf("."))][a.name.slice(a.name.indexOf(".") + 1)] = v;
  }
  if (q.offsets.size > 1) throw new Error(DATES);
  if ((q.bare || map.times.bare) && (q.zoned || map.times.zoned)) throw new Error("times with and without a time zone are mixed, and XACML leaves the answer to each engine");
  return out;
}
export { evalTerm };
