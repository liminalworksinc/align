// A decision table. The first row names the columns; every other row is one rule.
//
//   id,effect,action,resource type,principal.clearance:number,principal.roles:list,context.now:time,days,start,end,offset
//   R-1,permit,read,Document,>=3,,,,,,
//   R-2,forbid,*,*,,none of chief|deputy,,,,,
//
// Cells: empty or * means any value, even a missing one. Text, number, time and yes/no columns take a value, a|b|c, =x,
// !=x, >=x, <=x, >x, <x, x..y (both ends count), "present", "missing", "@principal.id" (another column's attribute, also
// after an operator). Text also takes "starts x", "ends x", "contains x". A list takes a|b (any of), "all of a|b",
// "only a|b", "none of a|b", "present", "missing". Text that looks like one of these goes in double quotes, inside the
// cell: ""present"" in CSV. Cells of one row are joined with and. Rows do not have an order: a forbid row always wins.
import { Refuse } from "./formula.mjs";
import { time } from "./english.mjs";
const TYPES = { text: "string", number: "int", "yes/no": "bool", list: "set", time: "timestamp", string: "string", int: "int", bool: "bool", set: "set", timestamp: "timestamp" };
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function rows(text) {
  const out = [];
  let row = [];
  let line = 1;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let first = 1;
  const end = () => {
    if (row.some((c) => c !== "")) out.push({ cells: row, line: first });
    row = [];
  };
  while (i < text.length) {
    let cell = "";
    if (!row.length) first = line;
    if (text[i] === '"') {
      for (i++; ; i++) {
        if (i >= text.length) throw new Refuse("a quoted cell does not end", `${first}`);
        if (text[i] === '"') {
          if (text[i + 1] !== '"') break;
          i++;
        }
        if (text[i] === "\n") line++;
        cell += text[i];
      }
      i++;
      if (i < text.length && !/[,\r\n]/.test(text[i])) throw new Refuse("text after a closing quote", `${line}`);
    } else {
      for (; i < text.length && !/[,\r\n]/.test(text[i]); i++) {
        if (text[i] === '"') throw new Refuse("a quote inside an unquoted cell", `${line}`);
        cell += text[i];
      }
    }
    row.push(cell.trim());
    if (text[i] === ",") {
      i++;
      if (i >= text.length || /[\r\n]/.test(text[i])) row.push("");
      if (i < text.length && !/[\r\n]/.test(text[i])) continue;
    }
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++, line++;
    end();
  }
  end();
  return out;
}

export function importCsv(text, { schema: given, file = "table.csv", name = "table" } = {}) {
  const [head, ...body] = rows(text);
  if (!head) throw new Refuse("the table is empty", file);
  const refused = [];
  const base = given ? JSON.parse(given) : null;
  const attributes = { ...(base?.attributes ?? {}) };
  const fixed = {};
  const columns = [];
  const seen = new Set();
  for (const [i, h] of head.cells.entries()) {
    const where = `${file}:${head.line} column ${i + 1}`;
    const low = h.toLowerCase().replace(/s$/, "");
    if (seen.has(low)) refused.push({ refused: `the column "${h}" is there twice`, where });
    seen.add(low);
    if (["id", "effect", "action", "resource type", "from", "until", "day", "start", "end", "offset"].includes(low)) {
      fixed[low] = i;
      continue;
    }
    const m = /^((?:principal|resource|context)\.[A-Za-z_]\w*)(?:\s*:\s*(.+))?$/.exec(h);
    const type = m && (m[2] ? TYPES[m[2].toLowerCase()] : attributes[m[1]]);
    if (!type) refused.push({ refused: m ? `the column "${h}" needs a type: ${m[1]}:text, :number, :yes/no, :list or :time` : `the column "${h}" is not known`, where });
    else if ((attributes[m[1]] ?? type) !== type) refused.push({ refused: `${m[1]} has another type in the schema`, where });
    else {
      attributes[m[1]] = type;
      columns.push({ i, attr: m[1], type });
    }
  }
  for (const k of ["id", "effect", "action", "resource type"]) if (fixed[k] === undefined) refused.push({ refused: `the table has no "${k}" column`, where: `${file}:${head.line}` });
  if (refused.length) throw Object.assign(new Refuse(refused[0].refused, refused[0].where), { all: refused });

  const no = (what) => {
    throw new Refuse(what);
  };
  const splitBar = (s) => {
    const out = s.match(/"(?:[^"\\]|\\.)*"|[^|]+/g) ?? [];
    return out.length === (s.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/\|/g)?.length ?? 0) + 1 ? out.map((x) => x.trim()) : no("an empty value between bars");
  };
  const one = (s, type) => {
    if (s === "") no("a value is missing");
    if (s.startsWith("@")) {
      const a = s.slice(1);
      if (!Object.hasOwn(attributes, a)) no(`${a} is not a column or a described attribute`);
      return { attr: a };
    }
    if (type === "string" || type === "set") {
      if (!s.startsWith('"')) return s.includes('"') ? no("a quote inside a value") : { lit: s };
      try {
        return { lit: JSON.parse(s) };
      } catch {
        return no(`${s} is not quoted text`);
      }
    }
    if (type === "bool") return /^(yes|true)$/i.test(s) ? { lit: true } : /^(no|false)$/i.test(s) ? { lit: false } : no(`"${s}" is not yes or no`);
    const v = /^-?\d+$/.test(s) ? Number(s) : type === "timestamp" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s) ? time(s) : undefined;
    return Number.isSafeInteger(v) ? { lit: v } : no(`"${s}" is not a ${type === "int" ? "whole number" : "time"}`);
  };
  const cell = (s, { attr, type }) => {
    const left = { attr };
    if (s === "present") return { op: "has", attr };
    if (s === "missing") return { op: "not", arg: { op: "has", attr } };
    if (type === "set") {
      const m = /^(any of|all of|only|none of)\s+(.*)$/.exec(s);
      const v = splitBar(m ? m[2] : s).map((x) => one(x, type));
      if (v.some((x) => x.attr) && (v.length > 1 || attributes[v[0].attr] !== "set")) no("a list is compared with values, or with one other list");
      const other = v[0].attr ? v[0] : { lits: v.map((x) => x.lit) };
      if (m?.[1] === "all of") return { op: "subset", left: other, right: left };
      if (m?.[1] === "only") return { op: "subset", left, right: other };
      const any = { op: "overlaps", left, right: other };
      return m?.[1] === "none of" ? { op: "not", arg: any } : any;
    }
    const word = type === "string" && /^(starts|ends|contains)\s+(.+)$/.exec(s);
    if (word) return { op: { starts: "startsWith", ends: "endsWith", contains: "contains" }[word[1]], left, right: one(word[2], type).attr ? no("only fixed text can go here") : one(word[2], type) };
    const m = /^(!=|>=|<=|=|>|<)\s*(.*)$/s.exec(s);
    const op = { "!=": "ne", ">=": "ge", "<=": "le", "=": "eq", ">": "gt", "<": "lt" }[m?.[1] ?? "="];
    const numeric = type === "int" || type === "timestamp";
    if (!numeric && !["eq", "ne"].includes(op)) no(`"${m[1]}" does not fit ${attr}`);
    const range = numeric && !m && /^(.+?)\.\.(.+)$/.exec(s);
    if (range) return { op: "and", args: [{ op: "ge", left, right: one(range[1].trim(), type) }, { op: "le", left, right: one(range[2].trim(), type) }] };
    const v = splitBar(m ? m[2] : s).map((x) => one(x, type));
    if (v.length === 1) return { op, left, right: v[0] };
    if (!["eq", "ne"].includes(op)) no("a comparison takes one value");
    const e = type === "string" && v.every((x) => !x.attr) ? { op: "in", left, right: { lits: v.map((x) => x.lit) } } : { op: "or", args: v.map((right) => ({ op: "eq", left, right })) };
    return op === "ne" ? { op: "not", arg: e } : e;
  };
  const actions = new Set(base?.actions);
  const types = new Set(base?.resourceTypes);
  const scope = (s, set, what) => {
    if (s === "*") return "*";
    if (!s) no(`the ${what} is empty: write * for all`);
    return splitBar(s).map((x) => {
      const v = one(x, "string").lit ?? no(`the ${what} must be a name`);
      if (base && !set.has(v)) no(`"${v}" is not in the schema`);
      set.add(v);
      return v;
    });
  };
  const rules = [];
  for (const { cells, line } of body) {
    try {
      if (cells.length !== head.cells.length) no(`the row has ${cells.length} cells and the header has ${head.cells.length}`);
      const get = (k) => (fixed[k] === undefined ? "" : cells[fixed[k]]);
      const effect = get("effect").toLowerCase();
      if (effect !== "permit" && effect !== "forbid") no(`the effect "${get("effect")}" is not permit or forbid`);
      const r = { id: get("id"), effect, actions: scope(get("action"), actions, "action"), resourceTypes: scope(get("resource type"), types, "resource type") };
      const args = [];
      for (const c of columns) {
        const s = cells[c.i];
        if (s === "" || s === "*") continue;
        try {
          args.push(cell(s, c));
        } catch (e) {
          if (e instanceof Refuse) no(`${c.attr}: ${e.reason}`);
          throw e;
        }
      }
      if (args.length) r.when = args.length === 1 ? args[0] : { op: "and", args };
      const w = {};
      for (const k of ["from", "until"]) if (get(k)) w[k] = one(get(k), "timestamp").lit;
      if (get("day")) w.days = splitBar(get("day")).map((d) => (DAYS.includes(d.toLowerCase().slice(0, 3)) ? DAYS.indexOf(d.toLowerCase().slice(0, 3)) : no(`"${d}" is not a day`)));
      for (const k of ["start", "end"]) {
        const m = get(k) && (/^([01]\d|2[0-3]):([0-5]\d)$/.exec(get(k)) ?? no(`"${get(k)}" is not a time of day such as 08:00`));
        if (m) w[k] = Number(m[1]) * 60 + Number(m[2]);
      }
      if ((w.start === undefined) !== (w.end === undefined)) no("start and end come together");
      if (w.days || w.start !== undefined) {
        const m = /^([+-])(\d\d):([0-5]\d)$/.exec(get("offset")) ?? (get("offset") === "UTC" ? [0, "+", 0, 0] : no("days and times of day need an offset such as -05:00 or UTC"));
        w.offset = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) + 0;
      } else if (get("offset")) no("an offset needs days or a time of day");
      if (Object.keys(w).length) {
        r.window = w;
        attributes["context.now"] ??= "timestamp";
      }
      r.source = { form: "csv", ref: `${file}:${line}` };
      rules.push(r);
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      refused.push({ refused: e.reason, where: `${file}:${line}` });
    }
  }
  if (refused.length) throw Object.assign(new Refuse(refused[0].refused, refused[0].where), { all: refused });
  const other = (set) => (set.size ? [...set] : ["(any)"]);
  return {
    ruleSet: { format: "align-policy/1", name, version: 1, schema: { ...(base ?? {}), actions: other(actions), resourceTypes: other(types), attributes }, rules },
    notes: base ? [] : [{ note: "no schema was given: only the actions and resource types in the table are declared, and a request for any other is malformed", where: file }],
  };
}
