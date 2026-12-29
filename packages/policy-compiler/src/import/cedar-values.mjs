// Cedar's data: values, their JSON form, the extension functions, and evaluation of a data term against a request and
// its entities. Long, decimal, datetime and duration are exact (BigInt). A failure in Cedar is `undefined` here.
import { enc } from "./formula.mjs";
import { MAX } from "../model.mjs";

const I64_MAX = 9223372036854775807n;
const ok64 = (n) => (n >= -I64_MAX - 1n && n <= I64_MAX ? n : undefined);
const DAY = 86400000n;
export const uid = (type, id) => ({ t: "Entity", type, id });
const ext = (t, v) => (v === undefined ? undefined : { t, v });
export const rec = (entries) => ({ t: "Record", m: new Map(entries) });
export const kindOf = (v) => (typeof v === "bigint" ? "Long" : typeof v === "string" ? "String" : typeof v === "boolean" ? "Bool" : v.t);
export function set(items) {
  const m = new Map(items.map((x) => [canon(x), x]));
  return { t: "Set", items: [...m.values()], keys: m };
}

// --- One text for each value, different for different values ---
export const uidText = (type, id) => `${type}::${JSON.stringify(id)}`;
const dec = (v) => {
  const a = (v < 0n ? -v : v).toString().padStart(5, "0");
  return `${v < 0n ? "-" : ""}${a.slice(0, -4)}.${a.slice(-4)}`;
};
export function canon(v) {
  switch (kindOf(v)) {
    case "Long": return `${v}`;
    case "String": return JSON.stringify(v);
    case "Bool": return `${v}`;
    case "Entity": return uidText(v.type, v.id);
    case "Set": return `[${[...v.keys.keys()].sort().join(",")}]`;
    case "Record": return `{${[...v.m].map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`).sort().join(",")}}`;
    case "decimal": return `decimal("${dec(v.v)}")`;
    case "ipaddr": return `ip("${v.six ? 6 : 4}/${v.v.toString(16)}/${v.prefix}")`;
    default: return `${v.t}("${v.v}")`;
  }
}
// The text used for set members and for values of unknown type: text stays as it is unless it could be read as another
// kind of value.
export const elemText = (v) => (typeof v === "string" && !/^-?\d+$|^true$|^false$|"|^[[{]/.test(v) ? v : canon(v));

// --- Extension functions ---
export function decimal(s) {
  const m = /^(-?)(\d+)\.(\d{1,4})$/.exec(s);
  if (!m) return undefined;
  return ext("decimal", ok64(BigInt(`${m[1]}${m[2]}${m[3].padEnd(4, "0")}`)));
}
function v4(s) {
  const p = s.split(".");
  if (p.length !== 4 || !p.every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) < 256)) return undefined;
  return p.reduce((n, x) => n * 256n + BigInt(x), 0n);
}
function v6(s) {
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const [a, b] = halves.map((h) => (h === "" ? [] : h.split(":")));
  if (![...a, ...(b ?? [])].every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
  const n = a.length + (b?.length ?? 0);
  if (b ? n > 7 : n !== 8) return undefined;
  return [...a, ...Array(b ? 8 - n : 0).fill("0"), ...(b ?? [])].reduce((x, g) => x * 65536n + BigInt(`0x${g}`), 0n);
}
export function ip(s) {
  if (s.length > 43 || (s.includes(":") && s.includes("."))) return undefined;
  const [addr, prefix, more] = s.split("/");
  if (more !== undefined) return undefined;
  const six = addr.includes(":");
  const bits = six ? 128 : 32;
  const v = six ? v6(addr) : v4(addr);
  if (v === undefined) return undefined;
  if (prefix !== undefined && !(/^(0|[1-9]\d{0,2})$/.test(prefix) && Number(prefix) <= bits)) return undefined;
  return { t: "ipaddr", six, v, prefix: prefix === undefined ? bits : Number(prefix) };
}
// The network as text: the family, then the bits that the prefix fixes. One network lies inside another exactly when
// its text starts with the other's.
export const ipBits = (x) => `${x.six ? 6 : 4}/${x.v.toString(2).padStart(x.six ? 128 : 32, "0").slice(0, x.prefix)}`;
export function datetime(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d):(\d\d)(?:\.(\d{3}))?(?:Z|([+-])(\d\d)(\d\d)))?$/.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, se, ms, oh, om] = [m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[9], m[10]].map((x) => Number(x ?? 0));
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  if (mo < 1 || mo > 12 || d < 1 || d > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]) return undefined;
  if (h > 23 || mi > 59 || se > 59 || oh > 23 || om > 59) return undefined;
  const t = new Date(0);
  t.setUTCFullYear(y, mo - 1, d);
  t.setUTCHours(h, mi, se, ms);
  const off = (oh * 60 + om) * 60000 * (m[8] === "-" ? -1 : 1);
  return ext("datetime", BigInt(t.getTime() - off));
}
export function duration(s) {
  const m = /^(-?)(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?(?:(\d+)ms)?$/.exec(s);
  if (!m || m.slice(2).every((x) => x === undefined)) return undefined;
  const [d, h, mi, se, ms] = m.slice(2).map((x) => BigInt(x ?? 0));
  const n = d * DAY + h * 3600000n + mi * 60000n + se * 1000n + ms;
  return ext("duration", ok64(m[1] ? -n : n));
}
const floor = (a, b) => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const is = (v, t) => v !== undefined && kindOf(v) === t;
const part = (n) => [["duration"], (a) => a.v / n];

// name -> [argument kinds, function]. All of them give a value or undefined, never a decision.
export const FUNCTIONS = {
  decimal: [["String"], decimal],
  ip: [["String"], ip],
  datetime: [["String"], datetime],
  duration: [["String"], duration],
  "+": [["Long", "Long"], (a, b) => ok64(a + b)],
  "-": [["Long", "Long"], (a, b) => ok64(a - b)],
  "*": [["Long", "Long"], (a, b) => ok64(a * b)],
  neg: [["Long"], (a) => ok64(-a)],
  offset: [["datetime", "duration"], (a, b) => ext("datetime", ok64(a.v + b.v))],
  durationSince: [["datetime", "datetime"], (a, b) => ext("duration", ok64(a.v - b.v))],
  toDate: [["datetime"], (a) => ext("datetime", ok64(floor(a.v, DAY) * DAY))],
  toTime: [["datetime"], (a) => ext("duration", a.v - floor(a.v, DAY) * DAY)],
  toMilliseconds: part(1n), toSeconds: part(1000n), toMinutes: part(60000n), toHours: part(3600000n), toDays: part(DAY),
  // Not Cedar functions: `like` patterns with several parts are read left to right, and each step asks for the text
  // after the first place a part occurs.
  "text after": [["String", "String"], (s, x) => (s.includes(x) ? s.slice(s.indexOf(x) + x.length) : undefined)],
  "text past": [["String", "String"], (s, x) => (s.startsWith(x) ? s.slice(x.length) : undefined)],
};
export const RESULT = {
  decimal: "decimal", ip: "ipaddr", datetime: "datetime", duration: "duration", "+": "Long", "-": "Long", "*": "Long", neg: "Long",
  offset: "datetime", durationSince: "duration", toDate: "datetime", toTime: "duration", toMilliseconds: "Long", toSeconds: "Long",
  toMinutes: "Long", toHours: "Long", toDays: "Long", "text after": "String", "text past": "String",
};
export function call(fn, args) {
  const [kinds, f] = FUNCTIONS[fn];
  return kinds.length === args.length && args.every((a, i) => is(a, kinds[i])) ? f(...args) : undefined;
}

// --- JSON ---
// Whole numbers become BigInt, so nothing is rounded on the way in.
export const parseJson = (text) =>
  JSON.parse(text, (_, v, c) => {
    if (typeof v !== "number") return v;
    if (/^-?\d+$/.test(c.source)) return BigInt(c.source);
    throw new Error(`the number ${c.source} is not a whole number`);
  });
const obj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const EXT = new Set(["decimal", "ipaddr", "datetime", "duration"]);
const CONSTRUCT = { decimal, ipaddr: ip, datetime, duration };
export const readUid = (j) => {
  const u = j?.__entity ?? j;
  if (!obj(u) || typeof u.type !== "string" || typeof u.id !== "string") throw new Error("an entity reference needs a type and an id");
  return uid(u.type, u.id);
};
// type: a resolved schema type, or undefined.
export function fromJson(j, type) {
  const bad = (what) => {
    throw new Error(what);
  };
  if (typeof j === "bigint" || typeof j === "boolean") return j;
  if (typeof j === "number") return Number.isSafeInteger(j) ? BigInt(j) : bad(`${j} is not a whole number that can be read exactly`);
  if (typeof j === "string") {
    if (type && EXT.has(type.type)) return CONSTRUCT[type.type](j) ?? bad(`"${j}" is not a valid ${type.type}`);
    return j;
  }
  if (Array.isArray(j)) return set(j.map((x) => fromJson(x, type?.element)));
  if (!obj(j)) return bad(`${j === null ? "null" : typeof j} is not a Cedar value`);
  const keys = Object.keys(j);
  if (keys.length === 1 && keys[0] === "__entity") return readUid(j);
  if (keys.length === 1 && keys[0] === "__extn") return extension(j.__extn) ?? bad("an extension value that does not load");
  if (type?.type === "Entity") return readUid(j);
  if (type && EXT.has(type.type) && typeof j.fn === "string") return extension(j) ?? bad("an extension value that does not load");
  return rec(Object.entries(j).map(([k, v]) => [k, fromJson(v, type?.attributes?.[k])]));
}
function extension(x) {
  if (!obj(x) || !Object.hasOwn(FUNCTIONS, x.fn) || x.fn.startsWith("text ")) return undefined;
  return call(x.fn, (x.args ?? [x.arg]).map((a) => fromJson(a)));
}
export class Entities {
  constructor(json, schema) {
    this.byUid = new Map();
    for (const e of json ?? []) {
      const u = readUid(e.uid);
      const def = schema?.entityTypes.get(u.type);
      this.byUid.set(uidText(u.type, u.id), {
        u,
        attrs: new Map(Object.entries(e.attrs ?? {}).map(([k, v]) => [k, fromJson(v, def?.shape?.attributes?.[k])])),
        tags: new Map(Object.entries(e.tags ?? {}).map(([k, v]) => [k, fromJson(v, def?.tags)])),
        parents: (e.parents ?? []).map(readUid).map((p) => uidText(p.type, p.id)),
      });
    }
    // The schema fixes the actions and their groups.
    if (schema) for (const [k, a] of schema.actions) this.byUid.set(k, { u: a.uid, attrs: new Map(), tags: new Map(), parents: a.memberOf });
    this.above = new Map();
  }
  // The entity itself and everything it is in, at any depth.
  ancestors(k) {
    let r = this.above.get(k);
    if (!r) {
      r = new Set([k]);
      for (const x of r) for (const p of this.byUid.get(x)?.parents ?? []) r.add(p);
      this.above.set(k, r);
    }
    return r;
  }
}

// --- Data terms ---
// {var}, {value}, {get: attribute}, {tag: term}, {fn, args}, {set}, {record}. A term reads and prepares data. It never holds a
// comparison, a membership test or a choice: those stay in the rule, where the five engines evaluate them.
export function evalTerm(term, q) {
  if (term.var) return q[term.var];
  if (term.value !== undefined) return term.value;
  if (term.get !== undefined) {
    const o = evalTerm(term.of, q);
    if (o === undefined) return undefined;
    if (o.t === "Record") return o.m.get(term.get);
    return o.t === "Entity" ? q.entities.byUid.get(uidText(o.type, o.id))?.attrs.get(term.get) : undefined;
  }
  if (term.tag) {
    const o = evalTerm(term.of, q);
    const k = evalTerm(term.tag, q);
    return is(o, "Entity") && is(k, "String") ? q.entities.byUid.get(uidText(o.type, o.id))?.tags.get(k) : undefined;
  }
  const many = (list) => {
    const r = list.map((x) => evalTerm(x, q));
    return r.includes(undefined) ? undefined : r;
  };
  if (term.fn) {
    const a = many(term.args);
    return a && call(term.fn, a);
  }
  if (term.set) {
    const a = many(term.set);
    return a && set(a);
  }
  const a = many(term.record.map(([, x]) => x));
  return a && rec(term.record.map(([k], i) => [k, a[i]]));
}
export const halves = (n) => [n >> 32n, n & 0xffffffffn];
export const LINKS = "links"; // kind for template links

// One attribute value in the form the rule set declares, or undefined when it is missing.
export function present(a, q) {
  if (a.kind === LINKS) {
    const { slot, template, op } = a.term;
    const me = canon(q[slot.slice(1)]);
    const mine = q.entities.ancestors(me);
    return q.links.filter((l) => l.template === template && l.args[slot] && (op === "==" ? canon(l.args[slot]) === me : mine.has(canon(l.args[slot])))).map((l) => enc(l.id));
  }
  const v = evalTerm(a.term, q);
  if (v === undefined) return undefined;
  const k = kindOf(v);
  switch (a.kind) {
    case "text": return enc(elemText(v));
    case "kind": return k;
    case "string": return k === "String" ? enc(v) : undefined;
    case "bool": return k === "Bool" ? v : undefined;
    case "set": return k === "Set" ? v.items.map((x) => enc(elemText(x))) : undefined;
    case "entities": return k === "Set" && v.items.every((x) => kindOf(x) === "Entity") ? v.items.map((x) => enc(elemText(x))) : undefined;
    case "in": return k === "Entity" ? [...q.entities.ancestors(uidText(v.type, v.id))].map(enc) : undefined;
    case "type": return k === "Entity" ? enc(v.type) : undefined;
    case "ip": return k === "ipaddr" ? ipBits(v) : undefined;
    // Every network that holds this one, as texts.
    case "networks": return k === "ipaddr" ? Array.from({ length: ipBits(v).length - 1 }, (_, i) => ipBits(v).slice(0, i + 2)) : undefined;
    default: {
      const [base, half] = a.kind.split(" ");
      if (k !== base) return undefined;
      const n = k === "Long" ? v : v.v;
      if (half) return Number(halves(n)[half === "high" ? 0 : 1]);
      const m = BigInt(MAX);
      // Compared only with constants inside the range, so the nearest end of the range compares the same.
      if (n >= -m && n <= m) return Number(n);
      if (a.exact) throw new Error(`the number ${n} is outside the range this language can hold`);
      return n > 0n ? MAX : -MAX;
    }
  }
}
