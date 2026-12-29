// XACML 3.0 data: values of each data type, the functions that prepare data, and requests. As in cedar-values.mjs, nothing
// here compares, tests membership or chooses. A failure (Indeterminate in XACML) is `undefined`.
import { older, upgradeRequest } from "./xacml-older.mjs";
import { MAX } from "../model.mjs";
import { enc, Refuse } from "./formula.mjs";
import { halves } from "./cedar-values.mjs";
import { NS } from "./xacml-schema.mjs";
import { kid, kids, parseXml } from "./xml.mjs";

const XS = "http://www.w3.org/2001/XMLSchema#";
const X1 = "urn:oasis:names:tc:xacml:1.0:data-type:";
export const TYPES = {
  ...Object.fromEntries(["string", "boolean", "integer", "double", "time", "date", "dateTime", "anyURI", "hexBinary", "base64Binary", "dayTimeDuration", "yearMonthDuration"].map((t) => [XS + t, t])),
  "urn:oasis:names:tc:xacml:2.0:data-type:dayTimeDuration": "dayTimeDuration", "urn:oasis:names:tc:xacml:2.0:data-type:yearMonthDuration": "yearMonthDuration",
  "http://www.w3.org/TR/2002/WD-xquery-operators-20020816#dayTimeDuration": "dayTimeDuration", "http://www.w3.org/TR/2002/WD-xquery-operators-20020816#yearMonthDuration": "yearMonthDuration",
  [`${X1}x500Name`]: "x500Name", [`${X1}rfc822Name`]: "rfc822Name",
};
export const ORDERED = { integer: 1, double: 1, time: 1, date: 1, dateTime: 1, dayTimeDuration: 1, yearMonthDuration: 1 };
const DAY = 86400000;

// A value or a step where engines in use, or XACML itself, leave more than one answer. It ends the import or the request.
const differ = (what) => {
  throw new Refuse(`${what}, which engines treat in different ways`);
};
const zone = (z, implied) => (z === undefined ? implied : z === "Z" ? 0 : (z[0] === "-" ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(4, 6))));
const ZONE = "(Z|[+-](?:0\\d|1[0-3]):[0-5]\\d|[+-]14:00)?";
const DATE = new RegExp(`^(\\d{4})-(\\d\\d)-(\\d\\d)${ZONE}$`);
const TIME = new RegExp(`^(\\d\\d):(\\d\\d):(\\d\\d)(?:\\.(\\d{1,3})0*)?${ZONE}$`);
const STAMP = new RegExp(`^(\\d{4})-(\\d\\d)-(\\d\\d)T(\\d\\d):(\\d\\d):(\\d\\d)(?:\\.(\\d{1,3})0*)?${ZONE}$`);
const utc = (y, m, d) => {
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  return y > 0 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.getTime() : undefined;
};
const clock = (h, m, s, f) => (h < 24 && m < 60 && s < 60 ? ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number((f ?? "0").padEnd(3, "0")) : undefined);
// at: the moment in UTC milliseconds. zone: minutes east, kept for arithmetic. bare: no zone was written.
const moment = (local, z) => ({ at: local - zone(z, 0) * 60000, zone: zone(z, 0), bare: z === undefined });
const ATTR = new Set(["CN", "OU", "O", "C", "L", "ST", "STREET", "DC", "UID"]);

// Text to a value; undefined when the text is not valid for the type or this importer cannot read it exactly.
export function parse(type, raw) {
  const s = type === "string" ? raw : raw.trim();
  let m;
  switch (type) {
    case "string": return s;
    // Engines disagree on whether the space around a URI or a boolean belongs to it.
    case "anyURI": return /\s/.test(raw) ? undefined : s;
    case "boolean": return { true: true, 1: true, false: false, 0: false }[raw];
    case "integer": return /^[+-]?\d{1,300}$/.test(s) ? BigInt(s.replace("+", "")) : undefined;
    // Engines differ on whether -0 equals 0, so it is not read.
    case "double": return Object.is(Number(s), -0) ? undefined : /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : { INF: Infinity, "-INF": -Infinity, NaN }[s];
    case "date": {
      if (!(m = DATE.exec(s))) return undefined;
      const d = utc(...m.slice(1, 4).map(Number));
      return d === undefined ? undefined : moment(d, m[4]);
    }
    // Engines disagree on whether 09:00:00 and 09:00:00.0 are one member of a bag or two.
    case "time": {
      if (/\.\d*0(?!\d)/.test(s)) return undefined;
      if (!(m = TIME.exec(s))) return undefined;
      const t = clock(m[1], m[2], m[3], m[4]);
      if (t === undefined) return undefined;
      const v = moment(t, m[5]);
      // Moved to UTC it would fall on the day before or after: some engines keep that day, others drop it.
      return v.at < 0 || v.at >= DAY ? undefined : v;
    }
    case "dateTime": {
      if (/\.\d*0(?!\d)/.test(s)) return undefined;
      if (!(m = STAMP.exec(s))) return undefined;
      const [d, t] = [utc(...m.slice(1, 4).map(Number)), clock(m[4], m[5], m[6], m[7])];
      return d === undefined || t === undefined ? undefined : moment(d + t, m[8]);
    }
    case "dayTimeDuration": {
      m = /^(-?)P(?:(\d{1,9})D)?(?:T(?=\d)(?:(\d{1,9})H)?(?:(\d{1,9})M)?(?:(\d{1,9})(?:\.(\d{1,3})0*)?S)?)?$/.exec(s);
      if (!m || m.slice(2).every((x) => x === undefined)) return undefined;
      const [d, h, mi, se] = m.slice(2, 6).map((x) => Number(x ?? 0));
      const n = d * DAY + h * 3600000 + mi * 60000 + se * 1000 + Number((m[6] ?? "0").padEnd(3, "0"));
      return Number.isSafeInteger(n) ? (m[1] ? -n : n) + 0 : undefined;
    }
    case "yearMonthDuration": {
      m = /^(-?)P(?:(\d{1,9})Y)?(?:(\d{1,9})M)?$/.exec(s);
      if (!m || (m[2] === undefined && m[3] === undefined)) return undefined;
      return (m[1] ? -1 : 1) * (Number(m[2] ?? 0) * 12 + Number(m[3] ?? 0)) + 0;
    }
    case "hexBinary": return /^([0-9a-fA-F]{2})*$/.test(s) ? s.toUpperCase() : undefined;
    case "base64Binary": {
      const b = s;
      return /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b) ? Buffer.from(b, "base64").toString("base64") : undefined;
    }
    case "rfc822Name": return (m = /^([^@\s]+)@([^@\s]+)$/.exec(s)) ? `${m[1]}@${m[2].toLowerCase()}` : undefined;
    case "x500Name": {
      const parts = s.split(",").map((x) => /^\s*([A-Za-z]+)\s*=\s*([^=+"\\#<>;]+?)\s*$/.exec(x));
      if (!parts.every((x) => x && ATTR.has(x[1].toUpperCase()) && /^[ -~]+$/.test(x[2]))) return undefined;
      return parts.map((x) => `${x[1].toLowerCase()}=${x[2].replace(/ +/g, " ").toLowerCase()}`).join(",");
    }
    default: return undefined;
  }
}
// One text for each value of a type; equal texts exactly when the type's -equal function holds. NaN equals nothing.
export function canon(type, v) {
  switch (type) {
    case "integer": case "boolean": return `${v}`;
    case "double": return v === Infinity ? "INF" : v === -Infinity ? "-INF" : `${v}`;
    case "date": case "dateTime": return new Date(v.at).toISOString();
    case "time": return `${v.at}ms`;
    case "dayTimeDuration": return `${v}ms`;
    case "yearMonthDuration": return `${v} months`;
    default: return v;
  }
}
// Whole numbers that keep the order of the type's values.
const bits = (d) => {
  const n = new DataView(new ArrayBuffer(8));
  n.setFloat64(0, d);
  const b = n.getBigInt64(0);
  return b < 0n ? -(b & 0x7fffffffffffffffn) : b;
};
export const rank = (type, v) => (type === "integer" ? v : type === "double" ? bits(v) : BigInt(typeof v === "number" ? v : v.at));

// --- Functions that prepare data: name -> [argument types, result type, function]. "T*" is a bag of T. ---
const F = {};
const [FIRST, LAST] = [-62135596800000 + DAY, 253402300800000 - DAY];
// Texts that no engine can take for a value of the type. Other texts that parse() does not read are left open.
const INVALID = { boolean: (s) => !/^(true|false|0|1)$/i.test(s), integer: (s) => !/\d/.test(s), double: (s) => !/\d|inf|nan/i.test(s), date: (s) => !/\d/.test(s), time: (s) => !/\d/.test(s), dateTime: (s) => !/\d/.test(s), dayTimeDuration: (s) => !/P/i.test(s), yearMonthDuration: (s) => !/P/i.test(s), rfc822Name: (s) => !s.includes("@"), x500Name: (s) => !s.includes("=") };
const put = (name, args, result, f, v = "1.0") => (F[name] = { args, result, f, urn: `urn:oasis:names:tc:xacml:${v}:function:${name}` });
put("integer-add", ["integer", "integer"], "integer", (...a) => a.reduce((x, y) => x + y));
F["integer-add"].many = true;
put("integer-multiply", ["integer", "integer"], "integer", (...a) => a.reduce((x, y) => x * y));
F["integer-multiply"].many = true;
put("integer-subtract", ["integer", "integer"], "integer", (a, b) => a - b);
put("integer-divide", ["integer", "integer"], "integer", (a, b) => (b === 0n ? undefined : a / b));
put("integer-mod", ["integer", "integer"], "integer", (a, b) => (b === 0n ? undefined : a % b));
put("integer-abs", ["integer"], "integer", (a) => (a < 0n ? -a : a));
put("double-add", ["double", "double"], "double", (...a) => a.reduce((x, y) => x + y));
F["double-add"].many = true;
put("double-multiply", ["double", "double"], "double", (...a) => a.reduce((x, y) => x * y));
F["double-multiply"].many = true;
put("double-subtract", ["double", "double"], "double", (a, b) => a - b);
put("double-divide", ["double", "double"], "double", (a, b) => (b === 0 ? undefined : Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(a / b) ? a / b : differ("a division with an infinite number")));
put("double-abs", ["double"], "double", Math.abs);
put("floor", ["double"], "double", (a) => Math.floor(a));
put("round", ["double"], "double", (a) => {
  const f = Math.floor(a);
  // Half goes to the even neighbour in some engines and upwards in others, so an exact half has no agreed answer.
  return a - f === 0.5 ? differ("round of an exact half") : Math.round(a);
});
put("integer-to-double", ["integer"], "double", (a) => Number(a));
put("double-to-integer", ["double"], "integer", (a) => (Math.abs(a) <= MAX ? BigInt(Math.trunc(a)) : differ("double-to-integer of a very large number")));
put("string-normalize-space", ["string"], "string", (a) => a.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""));
put("string-normalize-to-lower-case", ["string"], "string", (a) => a.toLowerCase());
put("string-concatenate", ["string", "string"], "string", (...a) => a.join(""), "2.0");
F["string-concatenate"].many = true;
put("uri-string-concatenate", ["anyURI", "string"], "anyURI", (...a) => a.join(""), "2.0");
F["uri-string-concatenate"].rest = "string";
for (const t of ["string", "anyURI"])
  put(`${t}-substring`, [t, "integer", "integer"], "string", (s, a, b) => {
    const [x, y] = [Number(a), b === -1n ? s.length : Number(b)];
    return x >= 0 && x <= y && y <= s.length ? s.slice(x, y) : undefined;
  }, "3.0");
for (const t of ["boolean", "integer", "double", "time", "date", "dateTime", "anyURI", "dayTimeDuration", "yearMonthDuration", "x500Name", "rfc822Name"]) {
  put(`${t}-from-string`, ["string"], t, (s) => parse(t, s) ?? (s.trim() && INVALID[t]?.(s) ? undefined : differ(`"${s.slice(0, 40)}" as a ${t}`)), "3.0");
  if (["boolean", "integer", "anyURI"].includes(t)) put(`string-from-${t}`, [t], "string", (v) => canon(t, v), "3.0");
}
const past = () => differ("a date outside the years 1 to 9999");
// Not XACML functions: a pattern with .* inside is read left to right, and each step asks for the text after the first place
// a part occurs. "." does not stand for a line end, so a text with one is not read.
const line = (s) => (/[\n\r\u0085\u2028\u2029]/.test(s) ? differ("a pattern with .* on a text with several lines") : s);
const after = (s, x) => (line(s).includes(x) ? s.slice(s.indexOf(x) + x.length) : undefined);
const beyond = (s, x) => (line(s).startsWith(x) ? s.slice(x.length) : undefined);
const each = (f) => (list, x) => list.map((s) => f(s, x)).filter((s) => s !== undefined);
put("text after", ["string", "string"], "string", after);
put("text past", ["string", "string"], "string", beyond);
put("texts after", ["string*", "string"], "string*", each(after));
put("texts past", ["string*", "string"], "string*", each(beyond));
const shift = (v, ms) => (v.at + ms >= FIRST && v.at + ms < LAST ? { ...v, at: v.at + ms } : past());
const months = (v, n) => {
  const local = new Date(v.at + v.zone * 60000);
  const total = local.getUTCFullYear() * 12 + local.getUTCMonth() + n;
  const [y, m] = [Math.floor(total / 12), ((total % 12) + 12) % 12];
  if (y < 1 || y > 9999) return past();
  const last = new Date(Date.UTC(2000, 0, 1));
  last.setUTCFullYear(y, m + 1, 0);
  const d = Math.min(local.getUTCDate(), last.getUTCDate());
  const out = utc(y, m + 1, d) + (((v.at + v.zone * 60000) % DAY) + DAY) % DAY;
  return { ...v, at: out - v.zone * 60000 };
};
put("dateTime-add-dayTimeDuration", ["dateTime", "dayTimeDuration"], "dateTime", (a, b) => shift(a, b), "3.0");
put("dateTime-subtract-dayTimeDuration", ["dateTime", "dayTimeDuration"], "dateTime", (a, b) => shift(a, -b), "3.0");
for (const t of ["dateTime", "date"]) {
  put(`${t}-add-yearMonthDuration`, [t, "yearMonthDuration"], t, (a, b) => months(a, b), "3.0");
  put(`${t}-subtract-yearMonthDuration`, [t, "yearMonthDuration"], t, (a, b) => months(a, -b), "3.0");
}
const uniq = (t, list) => [...new Map(list.map((v) => [canon(t, v), v])).values()];
for (const t of Object.values(TYPES)) {
  const v = t.endsWith("Duration") ? "3.0" : "1.0";
  put(`${t}-one-and-only`, [`${t}*`], t, (b) => (b.length === 1 ? b[0] : undefined), v);
  put(`${t}-bag-size`, [`${t}*`], "integer", (b) => BigInt(b.length), v);
  put(`${t}-bag`, [t], `${t}*`, (...a) => a, v);
  F[`${t}-bag`].any = true;
  put(`${t}-intersection`, [`${t}*`, `${t}*`], `${t}*`, (a, b) => uniq(t, a).filter((x) => b.some((y) => canon(t, x) === canon(t, y))), v);
  put(`${t}-union`, [`${t}*`, `${t}*`], `${t}*`, (...a) => uniq(t, a.flat()), v);
  F[`${t}-union`].many = true;
}
export const FUNCTIONS = F;

// --- Requests ---
const last = (urn) => urn.split(/[:/#]/).filter(Boolean).at(-1) ?? "value";
export const shortName = last;
const ENV = "urn:oasis:names:tc:xacml:3.0:attribute-category:environment";

export function readRequest(text) {
  const given = typeof text === "string" ? parseXml(text) : text;
  const root = older(given) && given.name === "Request" ? upgradeRequest(given) : given;
  if (root.name !== "Request") throw new Error("this is not a XACML request");
  if (root.ns !== NS) throw new Error("the request is not in the XACML 3.0 namespace");
  if (root.attrs.CombinedDecision === "true") throw new Error("combined decisions are not supported");
  if (kid(root, "MultiRequests")) throw new Error("a request for several decisions");
  const categories = new Map();
  for (const a of kids(root, "Attributes")) {
    if (categories.has(a.attrs.Category)) throw new Error("a request for several decisions (a category is repeated)");
    const list = kids(a, "Attribute").map((x) => ({
      id: x.attrs.AttributeId, issuer: x.attrs.Issuer,
      values: kids(x, "AttributeValue").map((v) => ({ type: v.attrs.DataType, text: v.text, plain: !kids(v).length })),
    }));
    if (list.some((x) => x.id === "urn:oasis:names:tc:xacml:2.0:profile:multiple:scope" || x.id === "urn:oasis:names:tc:xacml:3.0:profile:multiple:content-selector")) throw new Error("a request for several decisions");
    categories.set(a.attrs.Category, { list, content: kid(a, "Content") });
  }
  return categories;
}
// Paths made of names, //, / , text() and @name. Everything else in XPath is refused at import.
export function readPath(path, scope) {
  const steps = [];
  const re = /(\/\/|\/)(?:(text\(\))|(@)?(?:([A-Za-z_][\w.-]*):)?([A-Za-z_][\w.-]*))/y;
  while (re.lastIndex < path.length) {
    const m = re.exec(path);
    if (!m) throw new Refuse(`the XPath "${path}" uses parts that are not supported`);
    if (m[4] && scope[m[4]] === undefined) throw new Refuse(`the XPath prefix ${m[4]} is not declared`);
    steps.push({ deep: m[1] === "//", kind: m[2] ? "text" : m[3] ? "attribute" : "element", name: m[5], ns: m[4] ? scope[m[4]] : "" });
  }
  if (!steps.length || steps.slice(0, -1).some((s) => s.kind !== "element") || steps.at(-1).kind === "element") throw new Refuse(`the XPath "${path}" does not end in text() or an attribute`);
  if (steps.some((s) => s.kind === "attribute" && s.ns)) throw new Refuse("an XPath to an attribute with a prefix");
  return steps;
}
function select(content, steps) {
  if (!content) return [];
  let at = [{ children: kids(content), text: "", attrs: {} }];
  for (const s of steps) {
    const from = s.deep ? [...new Set(at.flatMap(function down(e) { return [e, ...kids(e).flatMap(down)]; }))] : at;
    if (s.kind === "text") return from.flatMap((e) => e.children.filter((c) => typeof c === "string"));
    if (s.kind === "attribute") return from.flatMap((e) => (Object.hasOwn(e.attrs, s.name) ? [e.attrs[s.name]] : []));
    at = [...new Set(from.flatMap((e) => kids(e).filter((c) => c.name === s.name && c.ns === s.ns)))];
  }
  return [];
}
const NOT_A_NUMBER = "the request leads to NaN, which engines compare in different ways";
const CLOCK = { "current-time": ["time", 11, 24], "current-date": ["date", 0, 10], "current-dateTime": ["dateTime", 0, 24] };

// --- Data terms: {value, type}, {bag: designator, type}, {fn, args, type}. type "T*" is a bag. ---
export function evalTerm(term, q) {
  if (term.value !== undefined) return term.value;
  if (term.bag) {
    const d = term.bag;
    const t = term.type.slice(0, -1);
    const read = (text) => parse(t, text) ?? (() => { throw new Error(`the request has "${text.slice(0, 40)}" as a ${t}, which cannot be read exactly`); })();
    const c = q.categories.get(d.category);
    let out;
    if (d.steps) out = select(c?.content, d.steps).map(read);
    else {
      out = (c?.list ?? []).filter((a) => a.id === d.id && (d.issuer === undefined || a.issuer === d.issuer)).flatMap((a) => a.values.filter((v) => v.type === d.dt).map((v) => (v.plain ? read(v.text) : read(""))));
      if (!out.length && d.category === ENV && d.id.startsWith("urn:oasis:names:tc:xacml:1.0:environment:current-")) {
        const w = CLOCK[last(d.id)];
        // The enforcement point supplies the clock when the request does not.
        if (w && w[0] === t && !(c?.list ?? []).some((a) => a.id === d.id)) {
          const iso = new Date(q.now).toISOString();
          out = [parse(t, w[0] === "date" ? `${iso.slice(0, 10)}Z` : iso.slice(w[1], w[2]))];
        }
      }
    }
    if (out.some((v) => Number.isNaN(v))) throw new Error(NOT_A_NUMBER);
    if (d.must && !out.length) return undefined;
    // The policy's conditions hold for texts with and without a zone; mixing the two needs an agreed local zone.
    if (out.some((v) => v?.bare)) q.bare = true;
    if (out.some((v) => v?.bare === false)) q.zoned = true;
    if (t === "date") for (const v of out) q.offsets.add(v.zone);
    return out;
  }
  const args = term.args.map((a) => evalTerm(a, q));
  const v = args.includes(undefined) ? undefined : F[term.fn].f(...args);
  if (Number.isNaN(v)) throw new Error(NOT_A_NUMBER);
  if (Object.is(v, -0)) throw new Error("the request leads to the double -0, which engines compare in different ways");
  return v;
}
const clip = (n, exact) => {
  const m = BigInt(MAX);
  if (n >= -m && n <= m) return Number(n);
  if (exact) throw new Error(`the number ${n} is outside the range this language can hold`);
  return n > 0n ? MAX : -MAX;
};
// The value of one declared attribute, or undefined when it is missing.
export function present(a, q) {
  const v = evalTerm(a.term, q);
  if (v === undefined) return undefined;
  const [kind, n] = a.kind.split(" ");
  const bag = a.term.type.endsWith("*");
  const t = bag ? a.term.type.slice(0, -1) : a.term.type;
  const rankOf = (x, half) => {
    const r = rank(t, x);
    return half ? Number(halves(r)[half === "high" ? 0 : 1]) : clip(r, a.exact);
  };
  if (bag) {
    if (kind === "size") return Math.min(v.length, MAX);
    if (!v.length) return undefined;
    if (kind === "set") return v.map((x) => enc(canon(t, x)));
    if (kind === "lower") return [...new Set(v.map((x) => enc(x.toLowerCase())))];
    if (kind === "least" || kind === "most") {
      const best = v.reduce((x, y) => (rank(t, y) < rank(t, x) === (kind === "least") && rank(t, y) !== rank(t, x) ? y : x));
      return rankOf(best, n);
    }
    // Pieces of each text, so that "one of these texts starts with abc" is a membership test.
    const size = Number(n);
    const cut = {
      first: (x) => (x.length < size ? [] : [x.slice(0, size)]),
      last: (x) => (x.length < size ? [] : [x.slice(x.length - size)]),
      pieces: (x) => Array.from({ length: Math.max(0, x.length - size + 1) }, (_, i) => x.slice(i, i + size)),
    }[kind];
    if (cut) return [...new Set(v.flatMap(cut))].filter((x) => x.isWellFormed()).map(enc);
    throw new Error(kind);
  }
  if (kind === "text") return enc(canon(t, v));
  // The letter at one place, to tell which of two texts comes first. Engines differ only on letters past U+D7FF.
  if (kind === "letter") return /[\uD800-\uFFFF]/.test(v) ? differ("the order of a text with rare letters") : Number(n) < v.length ? v.charCodeAt(Number(n)) : undefined;
  if (kind === "bool") return v;
  return rankOf(v, n);
}
