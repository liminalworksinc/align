// The builder's reference evaluator: a direct three-valued reading of SPEC.md. It shares no lowering with the compiler.
import { MAX, TS_MAX, goodString } from "./model.mjs";
const U = undefined;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function typeOk(v, t) {
  switch (t) {
    case "string": return goodString(v);
    case "bool": return typeof v === "boolean";
    case "int": return typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= MAX;
    case "timestamp": return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= TS_MAX;
    case "set": return Array.isArray(v) && v.every(goodString);
    default: return false;
  }
}

// Returns the attribute values, or null when the request is malformed.
export function read(model, q) {
  if (!isObj(q)) return null;
  for (const k of Object.keys(q)) if (!["action", "resourceType", "principal", "resource", "context", "history"].includes(k)) return null;
  if (!own(q, "action") || !model.actions.includes(q.action) || !own(q, "resourceType") || !model.resourceTypes.includes(q.resourceType)) return null;
  const v = new Map();
  for (const ns of ["principal", "resource", "context"]) {
    if (!own(q, ns)) continue;
    if (!isObj(q[ns])) return null;
    for (const [k, x] of Object.entries(q[ns])) {
      const t = model.base.get(`${ns}.${k}`);
      if (!t || !typeOk(x, t)) return null;
      v.set(`${ns}.${k}`, t === "set" ? new Set(x) : x);
    }
  }
  if (own(q, "history")) {
    if (!model.history || !Array.isArray(q.history) || q.history.length > 1000) return null;
    for (const h of q.history) {
      if (!isObj(h) || Object.keys(h).length !== model.history.size) return null;
      for (const [f, t] of model.history) if (!own(h, f) || !typeOk(h[f], t)) return null;
    }
  }
  const found = [];
  for (const d of model.derived) {
    const now = v.get("context.now");
    if (!own(q, "history") || now === U || d.match.some((m) => !v.has(m.attr)) || (d.plus && !v.has(d.plus))) continue;
    const hit = q.history.filter((h) => h.at > now - d.seconds && h.at <= now && d.match.every((m) => h[m.field] === v.get(m.attr)));
    if (d.kind === "count") found.push([d.name, hit.length]);
    else {
      let s = d.plus ? BigInt(v.get(d.plus)) : 0n;
      for (const h of hit) s += BigInt(h[d.field]);
      if (s > BigInt(MAX) || s < -BigInt(MAX)) return null;
      found.push([d.name, Number(s)]);
    }
  }
  for (const [k, x] of found) v.set(k, x);
  return v;
}

export function windowHolds(w, now) {
  if (w.from !== U && now < w.from) return false;
  if (w.until !== U && now >= w.until) return false;
  const local = now + w.offset * 60;
  const mod = (a, n) => ((a % n) + n) % n;
  const minute = mod(Math.floor(local / 60), 1440);
  const day = mod(Math.floor(local / 86400) + 4, 7);
  const on = (d) => !w.days || w.days.includes(d);
  if (w.start === U || w.start === w.end) return on(day);
  if (w.start < w.end) return on(day) && minute >= w.start && minute < w.end;
  return (on(day) && minute >= w.start) || (on((day + 6) % 7) && minute < w.end);
}

// true, false, or undefined for unknown
export function value(e, v) {
  switch (e.op) {
    case "true": return true;
    case "false": return false;
    case "and": {
      const r = e.args.map((a) => value(a, v));
      return r.includes(false) ? false : r.includes(U) ? U : true;
    }
    case "or": {
      const r = e.args.map((a) => value(a, v));
      return r.includes(true) ? true : r.includes(U) ? U : false;
    }
    case "not": {
      const r = value(e.arg, v);
      return r === U ? U : !r;
    }
    case "has": return v.has(e.attr);
    case "window": return v.has("context.now") ? windowHolds(e, v.get("context.now")) : U;
    default: {
      const get = (o) => (own(o, "attr") ? v.get(o.attr) : own(o, "lit") ? o.lit : new Set(o.lits));
      const l = get(e.left);
      const r = get(e.right);
      if (l === U || r === U) return U;
      switch (e.op) {
        case "eq": return l === r;
        case "ne": return l !== r;
        case "lt": return l < r;
        case "le": return l <= r;
        case "gt": return l > r;
        case "ge": return l >= r;
        case "in": return r.has(l);
        case "subset": return [...l].every((x) => r.has(x));
        case "overlaps": return [...l].some((x) => r.has(x));
        case "startsWith": return l.startsWith(r);
        case "endsWith": return l.endsWith(r);
        case "contains": return l.includes(r);
      }
      throw new Error(`operator ${e.op}`);
    }
  }
}
export const fires = (rule, v) => {
  const r = value(rule.cond, v);
  return rule.effect === "permit" ? r === true : r !== false;
};
export function decide(f) {
  if (f.status === "malformed") return { decision: "deny", status: "malformed", reasons: [] };
  if (f.forbid.length) return { decision: "deny", status: "ok", reasons: f.forbid };
  return { decision: f.permit.length ? "permit" : "deny", status: "ok", reasons: f.permit };
}
export function reference(model) {
  const index = new Map();
  for (const r of model.rules)
    for (const a of r.actions)
      for (const t of r.resourceTypes) {
        const k = JSON.stringify([a, t]);
        if (!index.has(k)) index.set(k, []);
        index.get(k).push(r);
      }
  const fired = (q) => {
    const v = read(model, q);
    const out = { permit: [], forbid: [], status: v ? "ok" : "malformed" };
    if (v) for (const r of index.get(JSON.stringify([q.action, q.resourceType])) ?? []) if (fires(r, v)) out[r.effect].push(r.id);
    out.permit.sort();
    out.forbid.sort();
    return out;
  };
  return { fired, evaluate: (q) => decide(fired(q)) };
}
