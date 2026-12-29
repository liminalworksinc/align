// PostgreSQL row-level security (CREATE POLICY) to a rule set. One SQL file gives one rule set: the tables are the resource
// types, select, insert, update and delete are the actions. A permissive policy becomes a permit, a restrictive one a forbid,
// and the check on the new row of an update becomes a forbid of its own, because Postgres lets one policy pass the old
// row and another the new one. SQL conditions are true, false or NULL; only true gives access.
// Policies that ask another table, or a function that decides by itself, are refused: their answer is not in the request.
import { MAX } from "../model.mjs";
import { and, Attributes, cmp, cmp2, enc, F, has, Ids, inList, member, member2, not, or, overlaps, Refuse, rule, T } from "./formula.mjs";

const TOKEN = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|\$([A-Za-z_]\w*)?\$|[eE]'(?:[^'\\]|\\.|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|\d+(?:\.\d+)?|[A-Za-z_][\w$]*|::|->>|->|<>|!=|<=|>=|[-+*/%=<>()[\],.;:|&~#@!?^`]/y;
function statements(text) {
  const out = [];
  let now = [];
  let line = 1;
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.length; ) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m) throw new Refuse(`"${text.slice(at, at + 12).split(/\s/)[0]}" cannot be read`, line);
    let s = m[0];
    const t = { line, s };
    if (/^\$/.test(s)) {
      const end = text.indexOf(s, TOKEN.lastIndex);
      if (end < 0) throw new Refuse("a $$ text without its end", line);
      t.kind = "body";
      t.s = text.slice(TOKEN.lastIndex, end);
      TOKEN.lastIndex = end + s.length;
      s = text.slice(at, TOKEN.lastIndex);
    } else if (/^(\s|--|\/\*)/.test(s)) t.kind = null;
    else if (/^[eE]'/.test(s)) t.kind = "escape";
    else if (s[0] === "'") [t.kind, t.s] = ["text", s.slice(1, -1).replace(/''/g, "'")];
    else if (s[0] === '"') [t.kind, t.s] = ["name", s.slice(1, -1).replace(/""/g, '"')];
    else if (/^\d/.test(s)) t.kind = "number";
    else if (/^[A-Za-z_]/.test(s)) [t.kind, t.s] = ["word", s.toLowerCase()];
    else t.kind = s;
    line += s.split("\n").length - 1;
    if (t.kind === ";") {
      if (now.length) out.push(now);
      now = [];
    } else if (t.kind) now.push(t);
  }
  if (now.length) out.push(now);
  return out;
}
const TYPE = { uuid: "uuid", text: "text", varchar: "text", "character varying": "text", int: "int", integer: "int", bigint: "int", smallint: "int", int2: "int", int4: "int", int8: "int", serial: "int", bigserial: "int", boolean: "bool", bool: "bool", json: "json", jsonb: "json", "uuid[]": "uuid[]", "text[]": "text[]" };
// Tables and functions that a Supabase database brings along.
const KNOWN = { "storage.objects": { id: "uuid", bucket_id: "text", name: "text", owner: "uuid", owner_id: "text" }, "storage.buckets": { id: "text", name: "text", owner: "uuid", owner_id: "text", public: "bool" }, "auth.users": { id: "uuid", email: "text" } };
const CALLS = { "auth.uid": "uuid", "auth.role": "text", "auth.email": "text", "auth.jwt": "json", "realtime.topic": "text" };
const COMMANDS = ["select", "insert", "update", "delete"];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const canon = (type, s, no) => {
  if (type === "uuid") return UUID.test(s.toLowerCase()) ? s.toLowerCase() : no(`"${s.slice(0, 40)}" is not a plain uuid`);
  if (type === "text" || type === "enum") return s;
  if (type === "int") return /^-?\d+$/.test(s) ? BigInt(s) : no(`"${s}" is not a whole number`);
  if (type === "bool") return { true: true, false: false, t: true, f: false }[s.toLowerCase()] ?? no(`"${s}" is not true or false`);
  return no(`a value of the type ${type}`);
};

class Reader {
  constructor(list, base) {
    this.l = list;
    this.i = 0;
    Object.assign(this, base);
  }
  no(reason) {
    throw new Refuse(reason, (this.l[this.i] ?? this.l.at(-1)).line);
  }
  is(...words) {
    return words.every((w, k) => this.l[this.i + k]?.kind === "word" && this.l[this.i + k].s === w);
  }
  take(...words) {
    if (!this.is(...words)) return false;
    this.i += words.length;
    return true;
  }
  sign(s) {
    if (this.l[this.i]?.kind !== s) return false;
    this.i++;
    return true;
  }
  need(s) {
    if (!(/^[a-z]/.test(s) ? this.take(s) : this.sign(s))) this.no(`"${s}" is expected here`);
  }
  name() {
    const t = this.l[this.i];
    if (t?.kind !== "word" && t?.kind !== "name") this.no("a name is expected here");
    this.i++;
    return t.s;
  }
  path() {
    const p = [this.name()];
    while (this.sign(".")) p.push(this.name());
    return p;
  }
  table() {
    const p = this.path();
    return p.length === 1 ? `public.${p[0]}` : p.join(".");
  }
  type() {
    let p = this.path().join(".").replace(/^(public|pg_catalog)\./, "");
    if (p === "character" && this.take("varying")) p = "character varying";
    if (this.sign("(")) {
      const n = this.l[this.i];
      while (!this.sign(")")) this.i++;
      if (p !== "varchar" && p !== "character varying") return `${p}(${n.s})`;
    }
    if (this.sign("[")) {
      this.need("]");
      p += "[]";
    }
    return TYPE[p] ?? (this.enums.has(p) ? "enum" : p);
  }
  // --- Conditions: {t, f} ---
  cond() {
    let a = this.both();
    while (this.take("or")) a = ((x, y) => ({ t: or(x.t, y.t), f: and(x.f, y.f) }))(a, this.both());
    return a;
  }
  both() {
    let a = this.neg();
    while (this.take("and")) a = ((x, y) => ({ t: and(x.t, y.t), f: or(x.f, y.f) }))(a, this.neg());
    return a;
  }
  neg() {
    if (this.take("not")) return (({ t, f }) => ({ t: f, f: t }))(this.neg());
    return this.test();
  }
  // A bracket may hold a condition or a value; try the value first.
  test() {
    const start = this.i;
    if (this.l[this.i]?.kind === "(") {
      let depth = 0;
      let end = this.i;
      for (; end < this.l.length; end++) {
        if (this.l[end].kind === "(") depth++;
        if (this.l[end].kind === ")" && --depth === 0) break;
      }
      const next = this.l[end + 1];
      if (!next || next.kind === ")" || next.kind === "," || (next.kind === "word" && ["and", "or"].includes(next.s))) {
        this.i++;
        const inner = this.is("select");
        if (inner && !this.bare()) this.no("a condition that asks another table");
        if (inner) this.i++;
        const c = this.cond();
        if (inner) this.alias();
        this.need(")");
        return c;
      }
      this.i = start;
    }
    if (this.is("exists")) this.no("a condition that asks another table");
    const a = this.value();
    if (this.take("is")) {
      const flip = this.take("not");
      if (a.guess) this.no("IS after a function whose kind of value is not in this file");
      const r = this.take("null") ? { t: not(this.given(a)), f: this.given(a) } : this.take("true") ? this.sure(this.truth(a), "t") : this.take("false") ? this.sure(this.truth(a), "f") : this.no("only NULL, TRUE or FALSE is read after IS");
      return flip ? { t: r.f, f: r.t } : r;
    }
    const flip = this.is("not", "in") && this.take("not");
    if (this.take("in")) {
      if (a.guess) this.no("IN after a function whose kind of value is not in this file");
      this.need("(");
      let r;
      if (this.take("select")) {
        if (!this.bare()) this.no("a condition that asks another table");
        const s = this.value();
        this.alias();
        if (!s.set) this.no("IN with a SELECT that is not one function call");
        r = this.inSet(a, s);
      } else {
        const list = [];
        do list.push(this.value());
        while (this.sign(","));
        const each = list.map((x) => this.compare("eq", a, x));
        r = { t: or(each.map((x) => x.t)), f: and(each.map((x) => x.f)) };
        const fixed = list.map((x) => (x.lit === undefined || a.term === undefined ? null : canon(a.type, x.lit, (m) => this.no(m))));
        if (a.term && list.length > 1 && a.type !== "bool" && !fixed.includes(null)) r = { t: inList(this.attr(a), fixed), f: and(this.given(a), not(inList(this.attr(a), fixed))) };
      }
      this.need(")");
      return flip ? { t: r.f, f: r.t } : r;
    }
    const op = { "=": "eq", "<>": "ne", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" }[this.l[this.i]?.kind];
    if (!op) return this.truth(a);
    this.i++;
    if (this.is("any") || this.is("some")) {
      this.i++;
      if (op !== "eq") this.no("ANY with something else than =");
      this.need("(");
      const s = this.value();
      this.need(")");
      if (!s.type?.endsWith("[]")) this.no("ANY of something that is not a list");
      return this.inSet(a, { ...s, set: true, type: s.type.slice(0, -2) });
    }
    return this.compare(op, a, this.value());
  }
  sure(b, side) {
    return { t: b[side], f: not(b[side]) };
  }
  // (SELECT value) without FROM is the value itself.
  bare() {
    let depth = 0;
    for (let k = this.i; k < this.l.length; k++) {
      if (this.l[k].kind === "(") depth++;
      if (this.l[k].kind === ")" && depth-- === 0) return true;
      if (this.l[k].kind === "word" && depth === 0 && ["from", "where", "union", "limit", "distinct"].includes(this.l[k].s)) return false;
    }
    return true;
  }
  alias() {
    if (this.take("as")) this.name();
  }
  truth(a) {
    if (a.lit === null) return { t: F, f: F };
    if (a.type !== "bool") this.no("a condition that is not true or false");
    if (a.lit !== undefined) return canon("bool", a.lit, (m) => this.no(m)) ? { t: T, f: F } : { t: F, f: T };
    return { t: cmp("eq", this.attr(a), true), f: cmp("eq", this.attr(a), false) };
  }
  given(a) {
    return a.lit === null ? F : a.lit !== undefined ? T : has(this.attr(a.set || ["int", "bool"].includes(a.type) ? a : { term: a.term, type: "text" }));
  }
  attr(a) {
    if (!["uuid", "text", "enum", "int", "bool"].includes(a.type)) this.no(`the type ${a.type} is not supported`);
    const kind = { int: "int", bool: "bool" }[a.type] ?? "text";
    return this.attributes.get(a.term, a.set ? "set" : kind, { exact: kind === "int", core: a.set ? "set" : { int: "int", bool: "bool" }[kind] ?? "string" });
  }
  compare(op, a, b) {
    if (a.lit === null || b.lit === null) return { t: F, f: F };
    const stop = (m) => this.no(m);
    if (a.guess || b.guess) stop("a function is compared, and what kind of value it gives is not in this file");
    if (a.set || b.set) stop("a list is compared with one value");
    if (a.lit !== undefined && b.lit !== undefined) {
      const type = a.type ?? b.type ?? "text";
      const [x, y] = [a, b].map((v) => canon(type, v.lit, stop));
      if (op !== "eq" && op !== "ne" && type !== "int") stop("an order between values that are not numbers");
      return { eq: x === y, ne: x !== y, lt: x < y, le: x <= y, gt: x > y, ge: x >= y }[op] ? { t: T, f: F } : { t: F, f: T };
    }
    if (a.lit !== undefined) return this.compare({ lt: "gt", le: "ge", gt: "lt", ge: "le" }[op] ?? op, b, a);
    if (b.lit === undefined && a.type !== b.type) stop(`a ${a.type} is compared with a ${b.type}`);
    if (b.lit !== undefined && b.type && b.type !== a.type && !(b.type === "text" && a.type === "enum")) stop(`a ${a.type} is compared with a ${b.type}`);
    if (op !== "eq" && op !== "ne") {
      if (a.type !== "int") stop("an order between values that are not numbers");
      const t = b.lit !== undefined ? cmp(op, this.attr(a), canon("int", b.lit, stop)) : cmp2(op, this.attr(a), this.attr(b));
      return { t, f: and(this.given(a), this.given(b), not(t)) };
    }
    const t = b.lit !== undefined ? cmp("eq", this.attr(a), canon(a.type, b.lit, stop)) : JSON.stringify(a.term) === JSON.stringify(b.term) ? this.given(a) : cmp2("eq", this.attr(a), this.attr(b));
    const f = and(this.given(a), this.given(b), not(t));
    return op === "eq" ? { t, f } : { t: f, f: t };
  }
  inSet(a, s) {
    if (a.lit === null) return { t: F, f: F };
    if (a.lit === undefined && a.type !== s.type) this.no(`a ${a.type} is looked up in a list of ${s.type}`);
    if (!["uuid", "text"].includes(s.type)) this.no(`a list of ${s.type}`);
    const set = this.attr({ ...s, set: true });
    const t = a.lit !== undefined ? member(canon(s.type, a.lit, (m) => this.no(m)), set) : member2(this.attr(a), set);
    return { t, f: and(this.given(a), has(set), not(t)) };
  }
  // --- Values: {lit, type?} or {term, type} ---
  value() {
    let v = this.first();
    for (;;) {
      if (this.sign("::")) {
        const to = this.type();
        if (v.lit !== undefined) v = { lit: v.lit, type: to };
        else if (to !== v.type) {
          if (to === "text" && ["uuid", "text", "enum", "name"].includes(v.type)) v = { term: v.term, type: "text" };
          else if (v.type === "text" && ["uuid", "json"].includes(to)) v = { term: { cast: to, of: v.term }, type: to };
          else this.no(`a ${v.type} turned into a ${to}`);
        }
      } else if (this.l[this.i]?.kind === "->" || this.l[this.i]?.kind === "->>") {
        const last = this.l[this.i++].kind === "->>";
        const k = this.l[this.i++];
        if (v.type !== "json" || (k?.kind !== "text" && k?.kind !== "number")) this.no("-> on something that is not JSON with a fixed key");
        v = { term: { part: k.kind === "number" ? Number(k.s) : k.s, of: v.term, ...(last ? { text: true } : {}) }, type: last ? "text" : "json" };
      } else return v;
    }
  }
  // The answer of a function, which whoever asks has to bring along like the name of the user. Its values are read here.
  fact(name) {
    const args = [];
    const kinds = [];
    if (!this.sign(")")) {
      do {
        const v = this.value();
        if (v.lit === null || v.folder || v.set || !(v.lit !== undefined ? ["text", "uuid", "int", undefined].includes(v.type) : ["uuid", "text", "int", "bool"].includes(v.type))) this.no(`the function ${name} with a value of a kind that is not read here`);
        args.push(v.lit !== undefined ? { lit: v.lit } : v.term);
        kinds.push(v.type ?? "text");
      } while (this.sign(","));
      this.need(")");
    }
    const type = this.returns.get(name);
    if (type && type !== "bool") this.no(`the function ${name} with values gives a ${type}`);
    (this.askedFor.get(name) ?? this.askedFor.set(name, new Set()).get(name)).add(kinds.join(","));
    return { term: { ask: name, args }, type: "bool", ...(type ? {} : { guess: true }) };
  }
  first() {
    const t = this.l[this.i] ?? this.no("the condition ends too soon");
    if (t.kind === "text" || t.kind === "number") {
      this.i++;
      return { lit: t.s, ...(t.kind === "number" ? { type: t.s.includes(".") ? "numeric" : "int" } : {}) };
    }
    if (t.kind === "-" && this.l[this.i + 1]?.kind === "number") {
      this.i += 2;
      return { lit: `-${this.l[this.i - 1].s}`, type: "int" };
    }
    if (this.sign("(")) {
      const inner = this.take("select");
      if (inner && !this.bare()) this.no("a condition that asks another table");
      const v = this.value();
      if (inner) this.alias();
      this.need(")");
      if (this.sign("[")) {
        const n = this.l[this.i++];
        this.need("]");
        if (!v.folder || n.kind !== "number") this.no("a list position");
        return { term: { folder: Number(n.s), of: v.folder }, type: "text" };
      }
      return v;
    }
    if (this.take("null")) return { lit: null };
    if (this.take("true")) return { lit: "true", type: "bool" };
    if (this.take("false")) return { lit: "false", type: "bool" };
    if (this.is("array") || this.is("case") || this.is("row")) this.no(`${t.s} in a condition`);
    if (this.take("coalesce")) {
      this.need("(");
      const list = [];
      do list.push(this.value());
      while (this.sign(","));
      this.need(")");
      if (list.some((x) => x.guess || !x.term || x.type !== list[0].type)) this.no("coalesce with fixed or different kinds of value");
      return { term: { either: list.map((x) => x.term) }, type: list[0].type };
    }
    if (this.is("current_user") || this.is("session_user")) return this.i++, { term: { call: t.s }, type: "text" };
    const p = this.path();
    if (!this.sign("(")) {
      const col = p.at(-1);
      if (p.length > 1 && !this.on.endsWith(`.${p.at(-2)}`)) this.no(`the column ${p.join(".")} is of another table`);
      const type = this.columns?.[col] ?? this.no(this.columns ? `the table ${this.on} has no column ${col} here` : `the columns of the table ${this.on} are not in this file`);
      return { term: { col, ...(this.next ? { next: true } : {}) }, type };
    }
    const name = p.join(".").replace(/^public\./, "");
    if (name === "current_setting") {
      const k = this.l[this.i++];
      if (k.kind !== "text") this.no("current_setting with a name that is not fixed");
      const soft = this.sign(",") && (this.take("true") || this.need("false"));
      this.need(")");
      return { term: { setting: k.s, ...(soft ? { soft: true } : {}) }, type: "text" };
    }
    if (name === "storage.foldername") {
      const v = this.value();
      this.need(")");
      if (!v.term || v.type !== "text") this.no("storage.foldername of something that is not text");
      return { folder: v.term };
    }
    if (this.l[this.i]?.kind !== ")") {
      if (!this.facts) this.no(`the function ${name} with values: it decides from data that is not in the request`);
      return this.fact(name);
    }
    const own = CALLS[name] ? { type: CALLS[name] } : this.functions.get(name);
    if (this.facts && (!own || (own.type === "bool" && !own.set))) return this.fact(name);
    if (!own) this.no(`the function ${name}, whose definition is not in this file`);
    this.need(")");
    if (own.type === "bool") this.no(`the function ${name} decides by itself: what it decides is not in the request`);
    return { term: { call: name }, type: own.type, ...(own.set ? { set: true } : {}) };
  }
}
const names = (term) => {
  const word = (t) => (t.roles ? "roles" : t.ask ? t.ask : t.lit !== undefined ? "" : t.col !== undefined ? t.col : t.call ?? t.setting ?? (t.either ? t.either.map(word).join("_or_") : t.folder ? `${word(t.of)}_folder_${t.folder}` : t.part !== undefined ? `${word(t.of)}_${t.part}` : word(t.of)));
  const row = (t) => t.col !== undefined || (t.of && row(t.of)) || t.either?.some(row) || t.args?.some(row);
  const next = (t) => t.next || (t.of && next(t.of)) || t.either?.some(next) || t.args?.some(next);
  return { ns: row(term) ? "resource" : "principal", base: `${next(term) ? "new_" : ""}${word(term)}` };
};

function readFile(text, schema) {
  const { tables, enums, functions, returns } = schema;
  const policies = [];
  const enabled = new Set();
  for (const l of statements(text)) {
    const r = new Reader(l, { enums });
    try {
      if (r.take("create", "type")) {
        const n = r.path().join(".").replace(/^public\./, "");
        if (r.take("as", "enum")) enums.add(n);
      } else if (r.is("create", "table") || r.is("create", "unlogged", "table")) {
        r.i += r.is("create", "table") ? 2 : 3;
        r.take("if", "not", "exists");
        const n = r.table();
        if (!r.sign("(")) continue;
        const cols = {};
        for (let depth = 0, start = true; r.i < l.length && depth >= 0; ) {
          if (start && !["constraint", "primary", "foreign", "unique", "check", "exclude", "like"].includes(l[r.i].kind === "word" ? l[r.i].s : "")) {
            const c = r.name();
            cols[c] = r.type();
          }
          start = false;
          const t = l[r.i++];
          if (t?.kind === "(") depth++;
          if (t?.kind === ")") depth--;
          if (t?.kind === "," && depth === 0) start = true;
        }
        tables.set(n, cols);
      } else if (r.take("alter", "table")) {
        r.take("if", "exists");
        r.take("only");
        const n = r.table();
        if (r.take("enable", "row", "level", "security")) enabled.add(n);
        else if (r.take("add")) {
          r.take("column");
          r.take("if", "not", "exists");
          if (!r.is("constraint") && !r.is("primary") && !r.is("foreign") && !r.is("unique") && !r.is("check")) (tables.get(n) ?? tables.set(n, {}).get(n))[r.name()] = r.type();
        }
      } else if (r.is("create", "function") || r.is("create", "or", "replace", "function")) {
        r.i += r.is("create", "function") ? 2 : 4;
        const n = r.path().join(".").replace(/^public\./, "");
        r.need("(");
        const none = r.sign(")");
        while (r.i < l.length && !r.is("returns")) r.i++;
        if (!r.take("returns")) continue;
        if (!none) {
          const many = r.take("setof") || r.is("table");
          const type = many ? "list" : r.type();
          // Two functions of one name: only what both give is certain.
          returns.set(n, returns.has(n) && returns.get(n) !== type ? "different kinds of value" : type);
          continue;
        }
        const set = r.take("setof");
        functions.set(n, { type: r.type(), ...(set ? { set } : {}) });
      } else if (r.is("create", "policy") || r.is("alter", "policy")) {
        const change = l[0].s === "alter";
        r.i += 2;
        policies.push({ name: r.name(), change, line: l[0].line, r, l });
      } else if (r.take("drop", "policy")) {
        r.take("if", "exists");
        const n = r.name();
        r.need("on");
        const t = r.table();
        for (let i = policies.length - 1; i >= 0; i--) {
          const p = policies[i];
          const at = new Reader(p.l, { enums });
          at.i = p.r.i;
          if (p.name === n && at.take("on") && at.table() === t) policies.splice(i, 1);
        }
      } else if (l.some((t) => t.kind === "body" && /create\s+policy|alter\s+policy|execute[\s\S]*policy/i.test(t.s))) policies.push({ name: "", inside: true, line: l[0].line, r });
    } catch (e) {
      // A definition this reader does not follow only matters if a policy needs it, and then the policy says so.
      if (!(e instanceof Refuse) || r.is("policy")) throw e;
    }
  }
  return { policies, enabled };
}

// refs: other SQL files, read only for tables, types and functions.
// functions "facts": the answer of a function that decides from its values comes with the request, and is not decided here.
// tables "readable": leave out every table that has a policy which cannot be read. Policies of one table never touch another.
export function importRls(text, { file = "policies.sql", name = "rls", refs = [], functions = "refuse", tables: which = "all" } = {}) {
  const schema = { tables: new Map(Object.entries(KNOWN)), enums: new Set(), functions: new Map(), returns: new Map() };
  for (const t of refs) {
    try {
      readFile(t, schema);
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
    }
  }
  const refused = [];
  let found;
  try {
    found = readFile(text, schema);
    if (!found.policies.length) throw new Refuse("no CREATE POLICY in this file", 1);
  } catch (e) {
    if (!(e instanceof Refuse)) throw e;
    const where = `${file}:${e.where}`;
    throw Object.assign(new Refuse(e.reason, where), { all: [{ refused: e.reason, where }], rules: 0, readable: 0 });
  }
  const attributes = new Attributes(names);
  const asked = new Map();
  const left = new Map();
  const read = [];
  for (const p of found.policies) {
    const r = p.r;
    let on = null;
    try {
      if (p.inside) throw new Refuse("a policy made inside procedural code", p.line);
      r.need("on");
      const table = r.table();
      on = table;
      if (p.change) throw new Refuse("ALTER POLICY", p.line);
      Object.assign(r, { on: table, columns: schema.tables.get(table), functions: schema.functions, returns: schema.returns, facts: functions === "facts", askedFor: asked, attributes });
      const q = { tokens: p.l.map(({ kind, s }) => ({ kind, s })), name: p.name, line: p.line, table, permissive: true, commands: COMMANDS, roles: null };
      if (r.take("as")) q.permissive = r.take("permissive") || (r.need("restrictive"), false);
      if (r.take("for")) q.commands = r.take("all") ? COMMANDS : [r.name()];
      if (!q.commands.every((c) => COMMANDS.includes(c))) r.no("the command of this policy");
      if (r.take("to")) {
        const roles = [];
        do roles.push(r.name());
        while (r.sign(","));
        if (roles.some((x) => x === "current_user" || x === "session_user" || x === "current_role")) r.no("a policy TO the current user");
        if (!roles.includes("public")) q.roles = roles;
      }
      const start = r.i;
      const part = (next) => {
        r.next = next;
        r.need("(");
        const c = r.cond();
        r.need(")");
        return c.t;
      };
      // The condition is read once for the old row and once for the new one.
      const usingAt = r.take("using") ? r.i : null;
      q.using = usingAt === null ? null : part(false);
      const checkAt = r.take("with", "check") ? r.i : null;
      const own = q.commands.length === 1 ? q.commands[0] : null;
      if ((own === "insert" && usingAt !== null) || ((own === "select" || own === "delete") && checkAt !== null)) r.no(`a policy for ${own} with the wrong kind of condition`);
      const again = (at, next) => {
        const end = r.i;
        r.i = at;
        const c = part(next);
        r.i = Math.max(end, r.i);
        return c;
      };
      const rowAt = checkAt ?? usingAt;
      // Postgres leaves a condition that is not written out of the list: a permissive policy then gives nothing for that row,
      // and a restrictive one takes nothing away.
      const none = q.permissive ? F : T;
      q.insert = rowAt === null ? none : again(rowAt, false);
      q.update = rowAt === null ? none : again(rowAt, true);
      q.using ??= none;
      // A semicolon is missing, and Postgres would not read the file at all.
      if (r.i < r.l.length) on = null;
      if (r.i < r.l.length) r.no(`"${r.l[r.i].s}" after the policy`);
      if (r.i === start && rowAt !== null) r.no("the policy cannot be read");
      read.push(q);
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      refused.push({ refused: e.reason, where: `${file}:${e.where ?? p.line}` });
      // Where a semicolon is missing, this statement may hold a policy of another table as well.
      left.set((p.l ?? []).slice(2).some((t) => t.kind === "word" && t.s === "policy") ? null : on, e.reason);
    }
  }
  const all = read.length;
  if (which === "readable" && !left.has(null)) read.splice(0, read.length, ...read.filter((x) => !left.has(x.table)));
  if (refused.length && (which !== "readable" || left.has(null) || !read.length)) throw Object.assign(new Refuse(refused[0].refused, refused[0].where), { all: refused, rules: found.policies.length, readable: all });
  const ids = new Ids();
  const rules = [];
  const add = (q, tail, effect, actions, when) => {
    if (when === F) return;
    const id = ids.take(`${q.name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[^A-Za-z]+|-+$/g, "").slice(0, 48)}${tail}`, `policy-${q.line}${tail}`);
    rules.push(rule(id, effect, actions, [q.table], when, { form: "rls", ref: `${file}:${q.line}`, policy: q.name }));
  };
  const role = (q) => (q.roles ? overlaps(attributes.get({ roles: true }, "set", { core: "set" }), q.roles) : T);
  const tables = [...new Set(read.map((q) => q.table))].sort();
  for (const q of read) {
    const old = q.commands.filter((c) => c !== "insert");
    if (q.permissive) {
      if (old.length) add(q, "", "permit", old, and(role(q), q.using));
      if (q.commands.includes("insert")) add(q, old.length ? "-insert" : "", "permit", ["insert"], and(role(q), q.insert));
    } else {
      if (old.length) add(q, "", "forbid", old, and(role(q), not(q.using)));
      if (q.commands.includes("insert")) add(q, old.length ? "-insert" : "", "forbid", ["insert"], and(role(q), not(q.insert)));
      if (q.commands.includes("update")) add(q, "-new-row", "forbid", ["update"], and(role(q), not(q.update)));
    }
  }
  for (const table of tables) {
    const list = read.filter((q) => q.table === table && q.permissive && q.commands.includes("update"));
    if (list.length) add({ name: `${table.replace(/^public\./, "")}-new-row`, line: list[0].line, table }, "", "forbid", ["update"], not(or(list.map((q) => and(role(q), q.update)))));
  }
  const used = attributes.used(rules);
  const ruleSet = { format: "align-policy/1", name, version: 1, schema: { actions: COMMANDS, resourceTypes: tables, attributes: Object.fromEntries(used.map((x) => [x.name, x.core])) }, rules };
  const map = { form: "rls", attributes: used.map(({ name: n, term, kind, exact }) => ({ name: n, kind, term, ...(exact ? { exact } : {}) })) };
  const notes = [{ note: "the answer is that of the policies alone: the table's owner and roles with BYPASSRLS pass them by, GRANTs still apply, and UPDATE or DELETE that reads the row also needs a policy for SELECT", where: file }];
  for (const t of tables) if (!found.enabled.has(t)) notes.push({ note: `this file does not switch row-level security on for ${t}; without it Postgres ignores these policies`, where: file });
  for (const [t, why] of left) notes.push({ note: `the table ${t} is left out, and every request for it is refused: ${why}`, where: file });
  for (const f of asked.keys()) notes.push({ note: `the function ${f} decides outside this rule set: each request must say what it answers for its values`, where: file });
  return { ruleSet, map, notes, asked, left: found.policies.length - read.length, policies: read.map(({ name: n, table, tokens }) => ({ name: n, table, tokens })), columns: schema.tables, functions: schema.functions };
}

// q: {command, table, row, newRow (for update), roles: every role the current one is a member of, session: {"auth.uid": ...,
// "app.tenant": ...}}. Values as Postgres prints them; null or absent is NULL.
// facts: {name: {values as a JSON list: true, false or null}}, for functions that decide outside the rule set.
export const factKey = (values) => JSON.stringify(values.map((v) => (v === undefined || v === null ? null : String(v))));
export function rlsRequest(map, q, seen) {
  const stop = (m) => {
    throw new Error(m);
  };
  const jsonPart = (x, k) => (x && typeof x === "object" && (Array.isArray(x) === (typeof k === "number")) && Object.hasOwn(x, k) ? x[k] : undefined);
  const value = (t) => {
    if (t.roles) return q.roles ?? stop("the request does not say which roles apply");
    if (t.col !== undefined) return ((t.next ? q.newRow : q.row) ?? stop("this request has no row"))[t.col] ?? undefined;
    if (t.lit !== undefined) return t.lit;
    if (t.ask) {
      const k = factKey(t.args.map(value));
      seen?.(t.ask, k);
      const v = q.facts?.[t.ask]?.[k];
      return v === undefined ? stop(`the request does not say what ${t.ask} answers`) : v ?? undefined;
    }
    if (t.call) return q.session?.[t.call] ?? undefined;
    if (t.setting) return q.session?.[t.setting] ?? (t.soft ? undefined : stop(`the setting ${t.setting} is missing, and Postgres would stop with an error`));
    if (t.either) return t.either.map(value).find((x) => x !== undefined);
    const v = value(t.of);
    if (v === undefined) return undefined;
    if (t.folder) return ((p) => (t.folder < p.length ? p[t.folder - 1] : undefined))(v.split("/"));
    if (t.cast === "uuid") return canon("uuid", v, stop);
    if (t.cast === "json") return JSON.parse(v);
    const x = jsonPart(v, t.part);
    if (x === undefined || x === null || !t.text) return x ?? undefined;
    return typeof x === "string" ? x : typeof x === "boolean" || Number.isSafeInteger(x) ? String(x) : stop("a JSON value whose text form is not certain");
  };
  const plain = (v) => enc(typeof v === "string" ? v : JSON.stringify(v));
  const out = { action: q.command, resourceType: q.table, principal: {}, resource: {}, context: {} };
  for (const a of map.attributes) {
    const n = a.name.indexOf(".");
    // An insert has only a new row and the other commands have only an old one, except update.
    if (JSON.stringify(a.term).includes('"next":true') && q.command !== "update") continue;
    const v = value(a.term);
    if (v === undefined) continue;
    if (a.kind === "int" && !(Number.isSafeInteger(Number(v)) && Math.abs(Number(v)) <= MAX)) stop("a number outside the range this language can hold");
    out[a.name.slice(0, n)][a.name.slice(n + 1)] = a.kind === "int" ? Number(v) : a.kind === "set" ? v.map(plain) : a.kind === "bool" && typeof v !== "boolean" ? canon("bool", String(v), stop) : a.kind === "text" ? plain(v) : v;
  }
  return out;
}
