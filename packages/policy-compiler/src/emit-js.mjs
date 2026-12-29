// JavaScript target. Plain functions, no dependencies, no eval.
import { minuteAttr, dayAttr } from "./lower.mjs";
const J = (v) => JSON.stringify(v).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
const CMP = { eq: "===", ne: "!==", lt: "<", le: "<=", gt: ">", ge: ">=" };

export function jsCondition(node, consts) {
  const val = (o) => (o.attr !== undefined ? `a[${J(o.attr)}]` : J(o.lit));
  const setOf = (o) => {
    if (o.attr !== undefined) return val(o);
    const key = J([...new Set(o.lits)]);
    if (!consts.has(key)) consts.set(key, `S${consts.size + 1}`);
    return consts.get(key);
  };
  const go = (n) => {
    switch (n.k) {
      case "const": return String(n.v);
      case "and": return `(${n.a.map(go).join(" && ")})`;
      case "or": return `(${n.a.map(go).join(" || ")})`;
      case "has": return `a[${J(n.attr)}] ${n.neg ? "===" : "!=="} undefined`;
      case "test": {
        const { left: l, right: r } = n;
        let t;
        if (CMP[n.op]) t = `${val(l)} ${CMP[n.op]} ${val(r)}`;
        else if (n.op === "dayIn") t = `[${r.days}].includes(${val(l)})`;
        else if (n.op === "in") t = `${setOf(r)}.has(${val(l)})`;
        else if (n.op === "subset") t = `subset(${setOf(l)}, ${setOf(r)})`;
        else if (n.op === "overlaps") t = `overlaps(${setOf(l)}, ${setOf(r)})`;
        else t = `${val(l)}.${{ startsWith: "startsWith", endsWith: "endsWith", contains: "includes" }[n.op]}(${J(r.lit)})`;
        if (n.neg) t = `!${CMP[n.op] ? `(${t})` : t}`;
        return n.missing
          ? `(${n.attrs.map((x) => `a[${J(x)}] === undefined`).join(" || ")} || ${t})`
          : `(${n.attrs.map((x) => `a[${J(x)}] !== undefined`).join(" && ")} && ${t})`;
      }
    }
    throw new Error(n.k);
  };
  return go(node);
}

// The request reader is shared with the Cedar adapter.
export function jsReader(p) {
  const { model: m, offsets } = p;
  return `const ACTIONS = new Set(${J(m.actions)});
const RESOURCE_TYPES = new Set(${J(m.resourceTypes)});
const ATTRIBUTES = new Map(${J([...m.base])});
const HISTORY = ${m.history ? `new Map(${J([...m.history])})` : "null"};
const MAX = 9007199254740991;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const whole = (v, lo, hi) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const text = (v) => typeof v === "string" && !/[\\u0000\\uFFFD]/.test(v) && !/\\p{Surrogate}/u.test(v);
const CHECK = {
  string: text,
  bool: (v) => typeof v === "boolean",
  int: (v) => whole(v, -MAX, MAX),
  timestamp: (v) => whole(v, 0, 253402300799),
  set: (v) => Array.isArray(v) && v.every(text),
};

// Returns the attributes by name, or null when the request is malformed. A missing attribute is undefined.
function read(q) {
  if (!isObject(q)) return null;
  for (const k of Object.keys(q)) if (!["action", "resourceType", "principal", "resource", "context", "history"].includes(k)) return null;
  if (!own(q, "action") || !ACTIONS.has(q.action) || !own(q, "resourceType") || !RESOURCE_TYPES.has(q.resourceType)) return null;
  const a = Object.create(null);
  for (const part of ["principal", "resource", "context"]) {
    if (!own(q, part)) continue;
    if (!isObject(q[part])) return null;
    for (const [k, v] of Object.entries(q[part])) {
      const type = ATTRIBUTES.get(part + "." + k);
      if (!type || !CHECK[type](v)) return null;
      a[part + "." + k] = type === "set" ? new Set(v) : v;
    }
  }
  if (own(q, "history")) {
    if (!HISTORY || !Array.isArray(q.history) || q.history.length > 1000) return null;
    for (const h of q.history) {
      if (!isObject(h) || Object.keys(h).length !== HISTORY.size) return null;
      for (const [f, type] of HISTORY) if (!own(h, f) || !CHECK[type](h[f])) return null;
    }
  }
  const now = a["context.now"];
${offsets.length ? `  if (now !== undefined) {
${offsets.map((o) => `    a[${J(dayAttr(o))}] = (Math.floor((now + ${o * 60} + 604800) / 86400) + 4) % 7;
    a[${J(minuteAttr(o))}] = Math.floor((now + ${o * 60} + 604800) / 60) % 1440;`).join("\n")}
  }
` : ""}${m.derived.map((d) => {
    const need = ["context.now", ...d.match.map((x) => x.attr), ...(d.plus ? [d.plus] : [])];
    const match = [`h.at > now - ${d.seconds}`, "h.at <= now", ...d.match.map((x) => `h[${J(x.field)}] === a[${J(x.attr)}]`)].join(" && ");
    return `  if (own(q, "history") && ${need.map((x) => `a[${J(x)}] !== undefined`).join(" && ")}) {
    let total = ${d.kind === "count" ? "0" : d.plus ? `BigInt(a[${J(d.plus)}])` : "0n"};
    for (const h of q.history) if (${match}) total += ${d.kind === "count" ? "1" : `BigInt(h[${J(d.field)}])`};
${d.kind === "sum" ? "    if (total > BigInt(MAX) || total < -BigInt(MAX)) return null;\n" : ""}    a[${J(d.name)}] = Number(total);
  }
`;
  }).join("")}  return a;
}
`;
}

export function emitJs(p) {
  const consts = new Map();
  const blocks = p.rules.map((r) => {
    const cond = jsCondition(r.body, consts);
    const scope = [
      r.actions.length === p.model.actions.length ? "" : r.actions.map((x) => `action === ${J(x)}`).join(" || "),
      r.resourceTypes.length === p.model.resourceTypes.length ? "" : r.resourceTypes.map((x) => `type === ${J(x)}`).join(" || "),
    ].filter(Boolean).map((s) => (s.includes("||") ? `(${s})` : s));
    return `  // rule ${r.id}\n  { id: ${J(r.id)}, effect: ${J(r.effect)}, applies: (action, type) => ${scope.join(" && ") || "true"},\n    when: (a) => ${cond} },`;
  });
  return `// Generated by align policy-compiler. Rule set ${J(p.model.name)}, version ${J(p.model.version)}. Do not edit.
${jsReader(p)}
const subset = (l, r) => { for (const x of l) if (!r.has(x)) return false; return true; };
const overlaps = (l, r) => { for (const x of l) if (r.has(x)) return true; return false; };
${[...consts].map(([v, n]) => `const ${n} = new Set(${v});`).join("\n")}

const RULES = [
${blocks.join("\n")}
];
const INDEX = new Map();
for (const action of ACTIONS) {
  INDEX.set(action, new Map());
  for (const type of RESOURCE_TYPES) INDEX.get(action).set(type, RULES.filter((r) => r.applies(action, type)));
}

export function fired(request) {
  const a = read(request);
  const out = { permit: [], forbid: [], status: a ? "ok" : "malformed" };
  if (a) for (const r of INDEX.get(request.action).get(request.resourceType)) if (r.when(a)) out[r.effect].push(r.id);
  out.permit.sort();
  out.forbid.sort();
  return out;
}

export function evaluate(request) {
  const f = fired(request);
  if (f.status !== "ok") return { decision: "deny", status: "malformed", reasons: [] };
  if (f.forbid.length) return { decision: "deny", status: "ok", reasons: f.forbid };
  return { decision: f.permit.length ? "permit" : "deny", status: "ok", reasons: f.permit };
}
`;
}
